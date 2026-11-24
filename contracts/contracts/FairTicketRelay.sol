// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {FairTicketActions} from "./FairTicketActions.sol";

/// @title FairTicket 代付與查詢模組：粉絲簽名、平台付手續費；以及訂單、候補名單、票券列表等查詢
/// @notice 不涉及付款的操作（領票、放棄或退出候補、釋出、提出或取消轉讓、退票、提領、取回）可以由粉絲簽一份 EIP-712 結構化簽章，
///         由平台的錢包送出交易並支付手續費。合約以「簽章者」身分執行；C-4 開始後代領的票與差額歸中籤者。
/// @dev 只透過 主合約 → 售票模組 → 本模組 的 delegatecall 執行（共用主合約的儲存）。
///      每個簽章者有遞增的流水號（sigNonces），簽章附期限，不能重送或挪用。
contract FairTicketRelay is FairTicketActions {
    address private immutable _self = address(this);

    /// @dev kind：1 領票(a=活動, b=位置)、2 放棄中籤／退出候補(a=活動, b=票區, c=位置)、3 釋出(a=票號)、
    ///      4 提出轉讓(a=票號, to=對象, c=價格)、5 取消轉讓(a=票號)、6 退票(a=票號)、7 提領、8 取回(a=票號, b=池中位置，C-3)
    struct Action {
        uint8   kind;
        uint256 a;
        uint256 b;
        uint256 c;
        address to;
        uint256 nonce;
        uint256 deadline;
    }

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant ACTION_TYPEHASH =
        keccak256("Action(uint8 kind,uint256 a,uint256 b,uint256 c,address to,uint256 nonce,uint256 deadline)");

    /// @notice EIP-712 網域：name「FairTicket」、version「1」、合約為主合約地址
    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("FairTicket"), keccak256("1"), block.chainid, address(this)));
    }

    function actionDigest(Action calldata x) public view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(ACTION_TYPEHASH, x.kind, x.a, x.b, x.c, x.to, x.nonce, x.deadline));
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    /// @notice 平台代送粉絲簽好的操作
    function execute(Action calldata x, bytes calldata sig) external nonReentrant {
        if (address(this) == _self) revert WrongStatus(); // 只能經由主合約呼叫
        if (block.timestamp > x.deadline) revert BadSignature();
        (address actor, ECDSA.RecoverError err, ) = ECDSA.tryRecover(actionDigest(x), sig);
        if (err != ECDSA.RecoverError.NoError || actor == address(0) || sigNonces[actor] != x.nonce) revert BadSignature();
        sigNonces[actor] = x.nonce + 1;

        uint8 k = x.kind;
        if (x.b > type(uint8).max && k == 2) revert InvalidParams();
        if (x.c > type(uint128).max && k == 4) revert InvalidParams();
        if (k == 1) _claim(actor, x.a, x.b);
        else if (k == 2) _leaveQueue(actor, x.a, uint8(x.b), x.c);
        else if (k == 3) _releaseToPool(actor, x.a);
        else if (k == 4) _offerToFriend(actor, x.a, x.to, uint128(x.c));
        else if (k == 5) _cancelFriendOffer(actor, x.a);
        else if (k == 6) _returnTicket(actor, x.a);
        else if (k == 7) _withdraw(actor);
        else if (k == 8) _reclaimFromPool(actor, x.a, x.b);
        else revert InvalidParams();
        emit ActionRelayed(actor, k, x.nonce, msg.sender);
    }

    /// @notice C-3：釋出者取回尚未配對的票，活動開始後仍可取回入場。
    function reclaimFromPool(uint256 tokenId, uint256 poolIndex) external {
        if (address(this) == _self) revert WrongStatus();
        _reclaimFromPool(msg.sender, tokenId, poolIndex);
    }

    function _reclaimFromPool(address actor, uint256 tokenId, uint256 poolIndex) private {
        Ticket storage t = _requireTicket(tokenId);
        if (!t.inPool) revert WrongStatus();
        if (poolSeller[tokenId] != actor) revert NotHolder();
        uint256 eventId = t.eventId;
        if (_statusOf(eventId) != Status.Drawn) revert WrongStatus();
        uint256 lane = _lane(eventId, t.zone);
        uint256[] storage pool = _pool[lane];
        if (poolIndex < poolHead[lane] || poolIndex >= pool.length || pool[poolIndex] != tokenId) revert WrongStatus();
        bytes32 holder = t.holder;
        if (held[eventId][holder] + pendingQty[eventId][holder] >= _events[eventId].maxPerPerson) revert LimitReached();
        pool[poolIndex] = pool[pool.length - 1];
        pool.pop();
        t.inPool = false;
        held[eventId][holder] += 1;
        delete poolSeller[tokenId];
        _update(actor, tokenId, address(0));
        emit TicketReclaimed(eventId, tokenId, holder, actor);
    }

    /// @notice TR-4：處理池中待配對的票（任何人可呼叫；身分驗證服務的 keeper 會定時呼叫，
    ///         避免候補名單前面有一長串已退出或志願不符的人時，自動配對的 20 步走不到下一位）
    function matchPool(uint256 eventId, uint8 zone, uint256 maxSteps) external {
        if (address(this) == _self) revert WrongStatus();
        _requireEvent(eventId);
        if (_statusOf(eventId) != Status.Drawn) revert WrongStatus();
        if (maxSteps == 0) revert InvalidParams();
        _matchPool(eventId, zone, maxSteps);
    }

    // ═════════════════════════════ 申訴成功：恢復購票資格 ═════════════════════════════

    /// @notice 主辦方確認誤判後，歸還被自己取消票券的人一張額度（每取消一張只能恢復一次），
    ///         對方可以重新購買或加入候補。抽選活動另外清除候補登記，讓對方可以重新加入候補。
    function restoreEligibility(uint256 eventId, bytes32 nullifier) external {
        if (address(this) == _self) revert WrongStatus();
        EventInfo storage e = _requireEvent(eventId);
        if (e.organizer != msg.sender) revert NotOrganizer();
        if (_revoked[eventId][nullifier] == 0) revert InvalidParams();
        if (_statusOf(eventId) != Status.Drawn || block.timestamp >= e.startTime) revert WrongStatus();
        _revoked[eventId][nullifier] -= 1;
        _restoreQuota(eventId, nullifier);
        // 抽選：每個匿名代號只能登記或候補一次；被取消的人原本的登記已結算（或票是受讓來的），清掉才能重新候補
        if (e.mode == Mode.Lottery) joined[_lane(eventId, 0)][nullifier] = false;
        emit EligibilityRestored(eventId, nullifier, msg.sender);
    }

    /// @notice 這個匿名代號在這場被取消、尚未恢復資格的票數
    function revocations(uint256 eventId, bytes32 nullifier) external view returns (uint256) {
        return _revoked[eventId][nullifier];
    }

    // ═════════════════════════════ 取消後退回退票手續費與轉讓抽成 ═════════════════════════════

    /// @notice 活動取消後，把當初退票時扣的手續費、轉讓時扣的抽成退回給本人（任何人可代為觸發，款項只會記給本人）
    /// @dev 兩者一直留在票款（revenue）裡；取消後主辦方不能結算，不退回就會永遠卡在合約
    function refundReturnFee(uint256 eventId, address wallet) external {
        if (address(this) == _self) revert WrongStatus(); // 只能經由主合約呼叫
        _requireEvent(eventId);
        if (_events[eventId].status != Status.Cancelled) revert WrongStatus();
        uint256 fee = returnFees[eventId][wallet];
        if (fee == 0) revert NothingToWithdraw();
        returnFees[eventId][wallet] = 0;
        revenue[eventId] -= fee;
        _refundFromEscrow(eventId, wallet, fee);
    }

    // ═════════════════════════════ 查詢（售票模組放不下，搬到這裡） ═════════════════════════════

    /// @notice 目前是第幾批（開賣前回傳 0）
    function currentBatch(uint256 eventId) external view returns (uint256) {
        EventInfo storage e = _events[eventId];
        if (e.batchSecs == 0 || block.timestamp < e.regStart) return 0;
        return (block.timestamp - e.regStart) / e.batchSecs;
    }

    function ordersLength(uint256 eventId) external view returns (uint256) {
        return _orders[eventId].length;
    }

    function getOrders(uint256 eventId, uint256 offset, uint256 limit) external view returns (Order[] memory out) {
        Order[] storage o = _orders[eventId];
        if (offset >= o.length) return new Order[](0);
        uint256 end = offset + limit;
        if (end > o.length) end = o.length;
        out = new Order[](end - offset);
        for (uint256 i = offset; i < end; ++i) out[i - offset] = o[i];
    }

    /// @notice 某錢包在某場活動的訂單（結算洗牌會改變索引，請以內容辨識）
    function ordersOf(uint256 eventId, address wallet) external view returns (Order[] memory out) {
        Order[] storage o = _orders[eventId];
        uint256 count;
        for (uint256 i; i < o.length; ++i) if (o[i].wallet == wallet) ++count;
        out = new Order[](count);
        uint256 k;
        for (uint256 i; i < o.length; ++i) if (o[i].wallet == wallet) out[k++] = o[i];
    }

    /// @notice 這位持有人還能指定轉讓（含分票）幾次
    function transfersLeft(uint256 eventId, bytes32 holder) external view returns (uint256) {
        uint256 b = bought[eventId][holder];
        uint256 allowance = uint256(_events[eventId].transferLimit) + (b > 0 ? b - 1 : 0);
        uint256 used = transfersUsed[eventId][holder];
        return used >= allowance ? 0 : allowance - used;
    }

    function queueLength(uint256 eventId, uint8 zone) external view returns (uint256) {
        return _queue[_lane(eventId, zone)].length;
    }

    function queueHead(uint256 eventId, uint8 zone) external view returns (uint256) {
        return _queueHead[_lane(eventId, zone)];
    }

    function getQueue(uint256 eventId, uint8 zone, uint256 offset, uint256 limit) external view returns (Entry[] memory out) {
        Entry[] storage q = _queue[_lane(eventId, zone)];
        if (offset >= q.length) return new Entry[](0);
        uint256 end = offset + limit;
        if (end > q.length) end = q.length;
        out = new Entry[](end - offset);
        for (uint256 i = offset; i < end; ++i) out[i - offset] = q[i];
    }

    /// @notice 某錢包在某票區候補名單（抽選為登記名單）的位置；抽選後位置會改變
    function positionsOf(uint256 eventId, uint8 zone, address wallet) external view returns (uint256[] memory out) {
        Entry[] storage q = _queue[_lane(eventId, zone)];
        uint256 count;
        for (uint256 i; i < q.length; ++i) if (q[i].wallet == wallet) ++count;
        out = new uint256[](count);
        uint256 k;
        for (uint256 i; i < q.length; ++i) if (q[i].wallet == wallet) out[k++] = i;
    }

    /// @notice 一次讀出這場每個票區的候補人數、候補起點、池中待配對張數、未售出名額（票區多時，網頁與自動配對不用一區問一次）
    function zoneQueues(uint256 eventId)
        external
        view
        returns (uint256[] memory len, uint256[] memory head, uint256[] memory pending, uint256[] memory left)
    {
        uint256 n = _events[eventId].zoneCount;
        len = new uint256[](n);
        head = new uint256[](n);
        pending = new uint256[](n);
        left = new uint256[](n);
        for (uint256 z; z < n; ++z) {
            uint256 lane = _lane(eventId, z);
            len[z] = _queue[lane].length;
            head[z] = _queueHead[lane];
            pending[z] = _pool[lane].length - poolHead[lane];
            left[z] = unsold[lane];
        }
    }

    /// @notice 某錢包在這場所有票區的候補（抽選為登記）位置：回傳兩個等長陣列（票區、位置）
    function positionsAll(uint256 eventId, address wallet) external view returns (uint256[] memory zones, uint256[] memory positions) {
        uint256 n = _events[eventId].zoneCount;
        uint256 count;
        for (uint256 z; z < n; ++z) {
            Entry[] storage q = _queue[_lane(eventId, z)];
            for (uint256 i; i < q.length; ++i) if (q[i].wallet == wallet) ++count;
        }
        zones = new uint256[](count);
        positions = new uint256[](count);
        uint256 k;
        for (uint256 z; z < n; ++z) {
            Entry[] storage q = _queue[_lane(eventId, z)];
            for (uint256 i; i < q.length; ++i) {
                if (q[i].wallet == wallet) {
                    zones[k] = z;
                    positions[k++] = i;
                }
            }
        }
    }

    function poolPending(uint256 eventId, uint8 zone) external view returns (uint256) {
        uint256 lane = _lane(eventId, zone);
        return _pool[lane].length - poolHead[lane];
    }

    function getPool(uint256 eventId, uint8 zone) external view returns (uint256[] memory) {
        return _pool[_lane(eventId, zone)];
    }

    struct TicketView {
        uint256 tokenId;
        uint256 eventId;
        address owner;
        bytes32 holder;
        bool    used;
        bool    inPool;
        bool    refunded;
        uint8   zone;
        uint32  seat;
        bool    companion;
        address offerTo;
        uint128 offerPrice;
    }

    /// @notice 前端用：一次讀取票號 [fromId, toId) 的狀態（toId 超過已發行數量時自動截斷）
    function getTickets(uint256 fromId, uint256 toId) external view returns (TicketView[] memory out) {
        if (fromId == 0) fromId = 1;
        if (toId > nextTokenId) toId = nextTokenId;
        if (fromId >= toId) return new TicketView[](0);
        out = new TicketView[](toId - fromId);
        for (uint256 id = fromId; id < toId; ++id) {
            Ticket storage t = tickets[id];
            FriendOffer storage o = friendOffers[id];
            out[id - fromId] = TicketView(id, t.eventId, _ownerOf(id), t.holder, t.used, t.inPool, t.refunded, t.zone, t.seat, t.companion, o.to, o.price);
        }
    }
}
