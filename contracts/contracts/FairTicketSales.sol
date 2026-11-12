// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {FairTicketActions} from "./FairTicketActions.sol";

/// @title FairTicket 售票模組：建立活動、分批搶購、查詢
/// @dev 只透過主合約 FairTicket 的 fallback 以 delegatecall 執行，狀態寫在主合約的儲存上。
///      直接呼叫本合約的寫入函式一律失敗（onlyDelegated）。
///
///      分批搶購（Mode.Batch）：
///        開賣後每 batchSecs 秒為一批。早一批的訂單一定先於晚一批處理；同一批之內，
///        以「該批結束後某個區塊的雜湊」做 Fisher–Yates 洗牌決定順序。
///        → 手快的人（早一批）一定贏手慢的人；腳本快幾毫秒、或出較高手續費搶同一區塊都沒有好處。
///        訂單下單時預付全額；結算時依序配位，剩餘張數不足的訂單全額退款（記入待提領款項）。
///        售完之後，釋出的票只配給該票區的候補名單（joinQueue），不放回去讓人「撿票」。
contract FairTicketSales is FairTicketActions {
    address private immutable _self = address(this);
    /// @notice 代付模組（粉絲簽名、平台付手續費）；本模組找不到的函式轉給它
    address public immutable relay;

    constructor(address relay_) {
        if (relay_.code.length == 0) revert InvalidParams();
        relay = relay_;
    }

    fallback() external payable {
        address m = relay;
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), m, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }

    modifier onlyDelegated() {
        if (address(this) == _self) revert WrongStatus();
        _;
    }

    // ═════════════════════════════ 建立活動（EV-1、EV-2） ═════════════════════════════

    /// @notice 建立活動。抽選：恰好一個票區，並承諾隨機種子；分批搶購：1～16 個票區，不需種子。
    function createEvent(EventParams calldata p, ZoneParams[] calldata zones, bytes32 seedCommit)
        external
        onlyDelegated
        returns (uint256 eventId)
    {
        uint256 nz = zones.length;
        if (
            nz == 0 ||
            nz > MAX_ZONES ||
            p.maxPerPerson == 0 ||
            p.maxPerPerson > MAX_PER_PERSON ||
            p.royaltyBps > MAX_ROYALTY_BPS ||
            p.regEnd <= p.regStart ||
            p.regEnd <= block.timestamp
        ) revert InvalidParams();
        if (p.mode == Mode.Lottery) {
            if (p.revealDeadline <= p.regEnd || p.startTime < p.revealDeadline || seedCommit == bytes32(0)) {
                revert InvalidParams();
            }
        } else if (p.batchSecs == 0 || p.batchSecs > MAX_BATCH_SECS || p.startTime < p.regEnd) {
            revert InvalidParams();
        }

        eventId = nextEventId++;
        for (uint256 i; i < nz; ++i) {
            if (zones[i].supply == 0 || (zones[i].accessible && p.mode == Mode.Lottery)) revert InvalidParams();
            _zones[eventId][i] = Zone({price: zones[i].price, supply: zones[i].supply, issued: 0, accessible: zones[i].accessible, allocated: 0});
        }
        EventInfo storage e = _events[eventId];
        e.organizer = msg.sender;
        e.mode = p.mode;
        e.maxPerPerson = p.maxPerPerson;
        e.royaltyBps = p.royaltyBps;
        e.transferLimit = p.transferLimit;
        e.onePerHolder = p.onePerHolder;
        e.zoneCount = uint8(nz);
        e.batchSecs = p.mode == Mode.Batch ? p.batchSecs : 0;
        e.regStart = p.regStart;
        e.regEnd = p.regEnd;
        e.startTime = p.startTime;
        e.revealDeadline = p.mode == Mode.Lottery ? p.revealDeadline : 0;
        e.seedCommit = p.mode == Mode.Lottery ? seedCommit : bytes32(0);
        e.status = Status.Created;
        emit EventCreated(eventId, msg.sender, p, zones, seedCommit);
    }

    // ═════════════════════════════ 活動管理與款項（EV、AD） ═════════════════════════════

    /// @notice EV-6：只有在登記（開賣）開始前可修改某個票區的票價、張數與每人上限；開始後一律失敗
    function updateEventParams(uint256 eventId, uint8 zone, uint128 price, uint32 supply, uint16 maxPerPerson)
        external
        onlyDelegated
        onlyOrganizer(eventId)
    {
        EventInfo storage e = _events[eventId];
        if (e.status != Status.Created || block.timestamp >= e.regStart) revert WrongStatus();
        if (zone >= e.zoneCount || supply == 0 || maxPerPerson == 0 || maxPerPerson > MAX_PER_PERSON) revert InvalidParams();
        Zone storage z = _zones[eventId][zone];
        z.price = price;
        z.supply = supply;
        e.maxPerPerson = maxPerPerson;
        emit EventParamsUpdated(eventId, zone, price, supply, maxPerPerson);
    }

    /// @notice EV-3：授權或移除驗票錢包
    function setGate(uint256 eventId, address gate, bool allowed) external onlyDelegated onlyOrganizer(eventId) {
        if (_events[eventId].status == Status.Cancelled) revert WrongStatus();
        isGate[eventId][gate] = allowed;
        emit GateUpdated(eventId, gate, allowed);
    }

    /// @notice EV-5：主辦方在活動開始前取消活動
    function cancelEvent(uint256 eventId) external onlyDelegated onlyOrganizer(eventId) {
        EventInfo storage e = _events[eventId];
        if (e.status == Status.Cancelled || block.timestamp >= e.startTime) revert WrongStatus();
        e.status = Status.Cancelled;
        emit EventCancelled(eventId, true);
    }

    /// @notice EV-5、LT-6：活動取消後，為未結算的登記或候補退款（任何人可代為觸發，款項只會記給本人）
    function refundCancelled(uint256 eventId, uint8 zone, uint256 position) external onlyDelegated {
        _requireEvent(eventId);
        if (_events[eventId].status != Status.Cancelled) revert WrongStatus();
        Entry[] storage q = _queue[_lane(eventId, zone)];
        if (position >= q.length) revert InvalidParams();
        Entry storage en = q[position];
        if (en.withdrawn || en.settled) revert AlreadyClaimed();
        en.withdrawn = true;
        _refundFromEscrow(eventId, en.wallet, _entryPrice(eventId, en));
    }

    /// @notice EV-5：活動取消後，為持票人（或池中票券的釋出者）退回原價
    function refundCancelledTicket(uint256 tokenId) external onlyDelegated {
        Ticket storage t = _requireTicket(tokenId);
        uint256 eventId = t.eventId;
        if (_events[eventId].status != Status.Cancelled) revert WrongStatus();
        if (t.refunded) revert AlreadyClaimed();
        t.refunded = true;
        address to = t.inPool ? poolSeller[tokenId] : _ownerOf(tokenId);
        if (to == address(0)) return; // 主辦方原始票，無人付款
        // 已售出的票（持有中或由持票人釋出到池中）：從票款中退回原價
        uint256 price = _price(eventId, t.zone);
        revenue[eventId] -= price;
        _refundFromEscrow(eventId, to, price);
    }

    /// @notice 活動開始後，主辦方把票款記入自己的待提領款項
    function settleRevenue(uint256 eventId) external onlyDelegated onlyOrganizer(eventId) {
        EventInfo storage e = _events[eventId];
        if (_statusOf(eventId) != Status.Drawn || block.timestamp < e.startTime) revert WrongStatus();
        uint256 amount = revenue[eventId];
        if (amount == 0) revert NothingToWithdraw();
        revenue[eventId] = 0;
        escrow[eventId] -= amount;
        _credit(msg.sender, amount);
        emit RevenueSettled(eventId, msg.sender, amount);
    }

    /// @notice 通行證簽章私鑰外洩時更換簽章者（第 9 節）
    function setPassSigner(address signer) external onlyDelegated onlyRole(DEFAULT_ADMIN_ROLE) {
        if (signer == address(0)) revert InvalidParams();
        emit PassSignerUpdated(passSigner, signer);
        passSigner = signer;
    }

    /// @notice 通行證雜湊
    function passHash(address wallet, bytes32 nullifier, uint256 eventId, uint64 expiry) external view returns (bytes32) {
        return _passHash(wallet, nullifier, eventId, expiry);
    }

    // ═════════════════════════════ 退票期（活動變更、一般退票） ═════════════════════════════

    /// @notice 主辦方開放退票期：持票人可在期限前自行退票，退回原價扣手續費，票回到候補池配給下一位。
    ///         一旦開放只能放寬：期限只能延後、手續費只能調低（避免開了又收回）。
    /// @param reasonCode 1 一般退票期、2 活動重大變更（場地、時間、演出內容）、3 視線或座位問題、9 其他
    function openRefundWindow(uint256 eventId, uint64 until, uint16 feeBps, uint8 reasonCode)
        external
        onlyDelegated
        onlyOrganizer(eventId)
    {
        EventInfo storage e = _events[eventId];
        if (_statusOf(eventId) != Status.Drawn) revert WrongStatus();
        if (reasonCode == 0 || until <= block.timestamp || until > e.startTime || feeBps > MAX_REFUND_FEE_BPS) revert InvalidParams();
        if (e.refundUntil > block.timestamp && (until < e.refundUntil || feeBps > e.refundFeeBps)) revert InvalidParams();
        e.refundUntil = until;
        e.refundFeeBps = feeBps;
        emit RefundWindowOpened(eventId, until, feeBps, reasonCode);
    }

    /// @notice 退票期內，持票人退回自己的票
    function returnTicket(uint256 tokenId) external onlyDelegated {
        _returnTicket(msg.sender, tokenId);
    }

    // ═════════════════════════════ 分批搶購 ═════════════════════════════

    /// @notice 下單並預付全額。同一位真人「持有＋未結算」的張數不得超過每人上限。
    function order(uint256 eventId, uint8 zone, uint16 qty, bytes32 nullifier, uint64 expiry, bytes calldata pass)
        external
        payable
        onlyDelegated
    {
        EventInfo storage e = _requireEvent(eventId);
        if (e.mode != Mode.Batch || e.status == Status.Cancelled) revert WrongStatus();
        if (block.timestamp < e.regStart || block.timestamp >= e.regEnd) revert WrongStatus();
        if (zone >= e.zoneCount || qty == 0) revert InvalidParams();
        Zone storage z = _zones[eventId][zone];
        if (z.issued >= z.supply) revert SoldOut();
        if (z.accessible && qty > MAX_ACCESSIBLE_QTY) revert InvalidParams();
        if (msg.value != uint256(z.price) * qty) revert WrongPayment();
        _verifyZonePass(eventId, zone, nullifier, expiry, pass);
        if (_quota(eventId, nullifier) + qty > e.maxPerPerson) revert LimitReached();

        uint32 batch = uint32((block.timestamp - e.regStart) / e.batchSecs);
        pendingQty[eventId][nullifier] += qty;
        escrow[eventId] += msg.value;
        batchSize[eventId][batch] += 1;
        _orders[eventId].push(Order({nullifier: nullifier, wallet: msg.sender, zone: zone, qty: qty, batch: batch, state: OrderState.Pending}));
        emit Ordered(eventId, nullifier, msg.sender, zone, qty, batch);
    }

    /// @notice 結算最早一個已結束的批次（任何人可呼叫；身分驗證服務會自動呼叫）。
    /// @dev 三個階段，各自一筆交易：
    ///      1. 錨定：記下目前區塊，本批亂數將取自它的雜湊（呼叫當下還不存在，無法預知）
    ///      2. 之後任一區塊：取得亂數，開始洗牌並配位（可分多次，每次 maxSteps 筆訂單）
    ///      只有一筆訂單的批次不需要亂數，錨定時直接處理。活動取消後，未結算的訂單一律退款。
    function settleBatch(uint256 eventId, uint256 maxSteps) external onlyDelegated {
        EventInfo storage e = _requireEvent(eventId);
        if (e.mode != Mode.Batch || maxSteps == 0) revert InvalidParams();
        Settlement storage s = settlement[eventId];
        Order[] storage o = _orders[eventId];
        uint256 i = s.cursor;
        if (i >= o.length) revert WrongStatus(); // 沒有待結算的訂單

        if (e.status == Status.Cancelled) {
            uint256 stop = i + maxSteps;
            if (stop > o.length) stop = o.length;
            for (; i < stop; ++i) _refundOrder(eventId, o[i]);
            s.cursor = uint32(i);
            s.segEnd = 0;
            s.rand = bytes32(0);
            return;
        }

        uint32 batch = o[i].batch;
        if (s.segEnd == 0) {
            if (!_batchClosed(e, batch)) revert WrongStatus(); // 這一批還沒結束
            uint32 size = batchSize[eventId][batch];
            s.segEnd = uint32(i) + size;
            s.anchorBlock = uint64(block.number);
            emit BatchAnchored(eventId, batch, block.number, size);
            if (size > 1) return;
            s.rand = bytes32(uint256(1)); // 只有一筆：不需要洗牌
        }
        if (s.rand == bytes32(0)) {
            if (block.number <= s.anchorBlock) revert WrongStatus();
            bytes32 bh = blockhash(s.anchorBlock);
            if (bh == bytes32(0)) {
                // 超過 256 個區塊沒人結算：重新錨定，避免使用可預測的 0
                s.anchorBlock = uint64(block.number);
                emit BatchAnchored(eventId, batch, block.number, s.segEnd - i);
                return;
            }
            s.rand = keccak256(abi.encodePacked(bh, eventId, batch));
            emit BatchRandomness(eventId, batch, bh, s.rand);
        }

        uint256 end = s.segEnd;
        uint256 start = end - batchSize[eventId][batch]; // 本批第一筆訂單的位置
        uint256 stopAt = i + maxSteps;
        if (stopAt > end) stopAt = end;
        bytes32 r = s.rand;
        for (; i < stopAt; ++i) {
            // 用「批次內的位置」(i - start) 計算，任何人只要知道本批的下單順序就能重算（lib/batch.js）
            uint256 j = i + (uint256(keccak256(abi.encodePacked(r, i - start))) % (end - i));
            if (j != i) {
                Order memory tmp = o[i];
                o[i] = o[j];
                o[j] = tmp;
            }
            _fillOrder(eventId, e, o[i]);
        }
        s.cursor = uint32(i);
        if (i == end) {
            s.segEnd = 0;
            s.rand = bytes32(0);
            emit BatchSettled(eventId, batch);
        }
    }

    /// @dev 剩餘張數足夠就整筆配位（先用候補池中被釋出的票，再配新座號），否則整筆退款
    function _fillOrder(uint256 eventId, EventInfo storage e, Order storage od) private {
        bytes32 n = od.nullifier;
        uint16 qty = od.qty;
        uint8 zone = od.zone;
        pendingQty[eventId][n] -= qty;
        Zone storage z = _zones[eventId][zone];
        uint256 lane = _lane(eventId, zone);
        uint256 pooled = _pool[lane].length - poolHead[lane];
        bool ok = uint256(z.supply - z.issued) + pooled >= qty &&
            _counted(eventId, n) + qty <= e.maxPerPerson &&
            block.timestamp < e.startTime;
        if (!ok) {
            od.state = OrderState.Refunded;
            _refundFromEscrow(eventId, od.wallet, uint256(z.price) * qty);
            emit OrderRefunded(eventId, n, od.wallet, zone, qty, od.batch);
            return;
        }
        od.state = OrderState.Filled;
        bought[eventId][n] += qty;
        uint256 price = z.price;
        uint256 first;
        for (uint256 k; k < qty; ++k) {
            uint256 tokenId;
            uint256 ph = poolHead[lane];
            if (ph < _pool[lane].length) {
                // 開賣期間被釋出的票：買家付的錢以原價付給賣家（扣主辦方抽成）
                tokenId = _pool[lane][ph];
                poolHead[lane] = ph + 1;
                Ticket storage t = tickets[tokenId];
                if (poolSeller[tokenId] != address(0)) _restoreQuota(eventId, t.holder);
                t.holder = n;
                t.inPool = false;
                held[eventId][n] += 1;
                _update(od.wallet, tokenId, address(0));
                address seller = poolSeller[tokenId];
                if (seller == address(0)) {
                    revenue[eventId] += price;
                } else {
                    uint256 royalty = (price * e.royaltyBps) / 10_000;
                    escrow[eventId] -= price;
                    _credit(e.organizer, royalty);
                    _credit(seller, price - royalty);
                }
            } else {
                tokenId = _newTicket(eventId, zone, n, od.wallet);
                revenue[eventId] += price;
            }
            // 無障礙席：同一筆訂單的第 2 張是陪同票
            tickets[tokenId].companion = z.accessible && k > 0;
            if (k == 0) first = tokenId;
            emit TicketClaimed(eventId, tokenId, k, n, od.wallet);
        }
        emit OrderFilled(eventId, n, od.wallet, zone, qty, od.batch, first);
    }

    function _refundOrder(uint256 eventId, Order storage od) private {
        if (od.state != OrderState.Pending) return;
        od.state = OrderState.Refunded;
        pendingQty[eventId][od.nullifier] -= od.qty;
        _refundFromEscrow(eventId, od.wallet, uint256(_zones[eventId][od.zone].price) * od.qty);
        emit OrderRefunded(eventId, od.nullifier, od.wallet, od.zone, od.qty, od.batch);
    }

    function _batchClosed(EventInfo storage e, uint32 batch) private view returns (bool) {
        if (block.timestamp >= e.regEnd) return true;
        return (block.timestamp - e.regStart) / e.batchSecs > batch;
    }

    // ═════════════════════════════ 查詢 ═════════════════════════════

    function getEventInfo(uint256 eventId) external view returns (EventInfo memory info, Status effectiveStatus) {
        info = _events[eventId];
        effectiveStatus = _statusOf(eventId);
    }

    /// @notice 依時間推算的狀態：抽選 Created 在登記開始後視為 Registering；分批搶購開賣後視為 Drawn
    function statusOf(uint256 eventId) external view returns (Status) {
        return _statusOf(eventId);
    }

    function getZones(uint256 eventId) external view returns (Zone[] memory out) {
        uint256 n = _events[eventId].zoneCount;
        out = new Zone[](n);
        for (uint256 i; i < n; ++i) out[i] = _zones[eventId][i];
    }
}
