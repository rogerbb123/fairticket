// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {FairTicketActions} from "./FairTicketActions.sol";

/// @title FairTicket：防黃牛實名票券（主合約）
/// @notice 一個真人（ME ID 匿名代號）每場有限購、鏈上公平抽選或分批搶購、只能原價轉讓、錢包簽章動態碼入場。
/// @dev 規格書第 11 節。所有款項採「先記帳、後提領」（AD-2）。
///      資金守恆：address(this).balance == totalCredits + Σ escrow[eventId]（T-19）。
///      合約大小超過 24KB 上限，因此「建立活動、分批搶購、查詢」放在 FairTicketSales，
///      本合約找不到的函式一律 delegatecall 給它（共用同一份儲存，見 FairTicketBase）。
///      前端與測試使用合併後的 ABI（contracts/lib/deploy.js 的 mergedAbi）。
contract FairTicket is FairTicketActions {
    /// @notice 售票模組（建立活動、分批搶購、查詢）
    address public immutable sales;

    constructor(address admin, address signer, address sales_) {
        if (admin == address(0) || signer == address(0) || sales_.code.length == 0) revert InvalidParams();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        passSigner = signer;
        sales = sales_;
        emit PassSignerUpdated(address(0), signer);
    }

    /// @dev 拒收直接轉入的款項（維持資金守恆）
    receive() external payable {
        revert WrongPayment();
    }

    /// @dev 其餘函式交給售票模組；模組在本合約的儲存上執行
    fallback() external payable {
        address m = sales;
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), m, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }

    // ═════════════════════════════ 公平抽選（LT） ═════════════════════════════

    /// @notice LT-1、LT-2：帶通行證登記並預付票價（單一票區的抽選）
    function register(uint256 eventId, bytes32 nullifier, uint64 expiry, bytes calldata pass) external payable {
        _register(eventId, 0, NONE, nullifier, expiry, pass);
    }

    /// @notice 多票區抽選：填第一、第二志願（pref2 = 255 表示不選），預付兩者中較高的票價。
    ///         開獎時依洗牌順序配位：第一志願有名額就配第一志願，否則第二志願，都沒有就候補。
    function registerZones(uint256 eventId, uint8 pref1, uint8 pref2, bytes32 nullifier, uint64 expiry, bytes calldata pass) external payable {
        _register(eventId, pref1, pref2, nullifier, expiry, pass);
    }

    function _register(uint256 eventId, uint8 pref1, uint8 pref2, bytes32 nullifier, uint64 expiry, bytes calldata pass) private {
        EventInfo storage e = _requireEvent(eventId);
        if (_statusOf(eventId) != Status.Registering || block.timestamp >= e.regEnd) revert WrongStatus();
        if (pref1 >= e.zoneCount || (pref2 != NONE && (pref2 >= e.zoneCount || pref2 == pref1))) revert InvalidParams();
        uint256 lane = _lane(eventId, 0);
        Entry[] storage q = _queue[lane];
        q.push(Entry({nullifier: nullifier, wallet: msg.sender, withdrawn: false, settled: false, pref1: pref1, pref2: pref2, assigned: NONE}));
        if (msg.value != _entryPrice(eventId, q[q.length - 1])) revert WrongPayment();
        _verifyPass(msg.sender, nullifier, eventId, expiry, pass);
        if (joined[lane][nullifier]) revert AlreadyJoined();

        if (e.status == Status.Created) e.status = Status.Registering;
        joined[lane][nullifier] = true;
        escrow[eventId] += msg.value;
        emit Registered(eventId, q.length - 1, nullifier, msg.sender, pref1, pref2);
    }

    /// @notice LT-3：登記截止後任何人可呼叫，記下未來第 5 個區塊為開獎區塊
    function closeRegistration(uint256 eventId) external {
        EventInfo storage e = _requireEvent(eventId);
        Status s = _statusOf(eventId);
        if (e.mode != Mode.Lottery || (s != Status.Created && s != Status.Registering) || block.timestamp < e.regEnd) revert WrongStatus();
        e.status = Status.Closed;
        e.drawBlock = block.number + DRAW_DELAY_BLOCKS;
        emit RegistrationClosed(eventId, e.drawBlock, _queue[_lane(eventId, 0)].length);
    }

    /// @notice LT-4：主辦方在開獎區塊之後、期限內公開種子
    function revealSeed(uint256 eventId, bytes32 seed) external onlyOrganizer(eventId) {
        EventInfo storage e = _events[eventId];
        if (e.status != Status.Closed) revert WrongStatus();
        if (block.number <= e.drawBlock) revert WrongStatus();        // 開獎區塊雜湊還不存在
        if (_revealExpired(e)) revert WrongStatus();                  // 逾期：只能取消
        if (keccak256(abi.encodePacked(seed)) != e.seedCommit) revert SeedMismatch();

        bytes32 bh = blockhash(e.drawBlock);
        e.randomness = keccak256(abi.encodePacked(seed, bh));
        e.status = Status.Drawing;
        emit SeedRevealed(eventId, seed, bh, e.randomness);
        if (_queue[_lane(eventId, 0)].length == 0) _completeDraw(eventId, e);
    }

    /// @notice LT-5：分批執行 Fisher–Yates 洗牌，任何人可呼叫
    function draw(uint256 eventId, uint256 maxSteps) external {
        EventInfo storage e = _requireEvent(eventId);
        if (e.status != Status.Drawing) revert WrongStatus();
        if (maxSteps == 0) revert InvalidParams();
        Entry[] storage q = _queue[_lane(eventId, 0)];
        uint256 n = q.length;
        uint256 i = e.drawCursor;
        uint256 end = i + maxSteps;
        if (end > n) end = n;
        bytes32 r = e.randomness;
        for (; i < end; ++i) {
            uint256 j = i + (uint256(keccak256(abi.encodePacked(r, i))) % (n - i));
            if (j != i) {
                Entry memory tmp = q[i];
                q[i] = q[j];
                q[j] = tmp;
            }
            _allocate(eventId, e, q[i], i);
        }
        e.drawCursor = uint32(i);
        emit DrawProgress(eventId, i, n);
        if (i == n) _completeDraw(eventId, e);
    }

    /// @notice LT-6：逾期未公開種子，任何人可觸發取消
    function cancelIfNotRevealed(uint256 eventId) external {
        EventInfo storage e = _requireEvent(eventId);
        if (e.status != Status.Closed || !_revealExpired(e)) revert WrongStatus();
        e.status = Status.Cancelled;
        emit EventCancelled(eventId, false);
    }

    /// @notice LT-7：中籤者領票（配到較便宜的志願時退回差額）
    function claim(uint256 eventId, uint256 position) external {
        _claim(msg.sender, eventId, position);
    }

    // ═════════════════════════════ 候補池與轉讓（TR） ═════════════════════════════

    /// @notice TR-1：退出候補（或放棄未領取的中籤），全額退款
    /// @dev 放棄中籤時，該席次以「主辦方原始票」進入候補池，配給下一位候補者
    function leaveQueue(uint256 eventId, uint8 zone, uint256 position) external {
        _leaveQueue(msg.sender, eventId, zone, position);
    }

    /// @notice TR-2：新的粉絲預付票價加入候補尾端；池中有票則立即配對。
    ///         抽選活動在抽選結束後；分批搶購只有在該票區售完後才能加入。
    function joinQueue(uint256 eventId, uint8 zone, bytes32 nullifier, uint64 expiry, bytes calldata pass) external payable {
        EventInfo storage e = _requireEvent(eventId);
        if (_statusOf(eventId) != Status.Drawn || block.timestamp >= e.startTime || zone >= e.zoneCount) revert WrongStatus();
        Zone storage z = _zones[eventId][zone];
        if (e.mode == Mode.Batch && z.issued < z.supply && block.timestamp < e.regEnd) revert WrongStatus(); // C-2：開賣期間還有票才須直接購買
        if (msg.value != z.price) revert WrongPayment();
        _verifyZonePass(eventId, zone, nullifier, expiry, pass);
        uint256 lane = _lane(eventId, e.mode == Mode.Lottery ? 0 : zone);
        if (joined[lane][nullifier] || (e.mode == Mode.Lottery && held[eventId][nullifier] > 0)) revert AlreadyJoined();
        if (_quota(eventId, nullifier) >= e.maxPerPerson) revert LimitReached();

        joined[lane][nullifier] = true;
        escrow[eventId] += msg.value;
        _queue[lane].push(Entry({nullifier: nullifier, wallet: msg.sender, withdrawn: false, settled: false, pref1: zone, pref2: NONE, assigned: NONE}));
        emit QueueJoined(eventId, zone, _queue[lane].length - 1, nullifier, msg.sender);
        _matchPool(eventId, zone, AUTO_MATCH_STEPS);
    }

    /// @notice TR-3、TR-4：持票人在活動開始前把票釋出到該票區的候補池
    function releaseToPool(uint256 tokenId) external {
        _releaseToPool(msg.sender, tokenId);
    }

    /// @notice TR-4：處理池中待配對的票（任何人可呼叫）
    function matchPool(uint256 eventId, uint8 zone, uint256 maxSteps) external {
        _requireEvent(eventId);
        if (_statusOf(eventId) != Status.Drawn) revert WrongStatus();
        if (maxSteps == 0) revert InvalidParams();
        _matchPool(eventId, zone, maxSteps);
    }

    /// @notice TR-6（第 1 步）：持票人提出指定轉讓（分票），價格不得高於該票區原價
    /// @dev 次數上限 = 主辦方設定的轉讓次數 + 自己買到的張數 − 1（分票）
    function offerToFriend(uint256 tokenId, address to, uint128 price) external {
        _offerToFriend(msg.sender, tokenId, to, price);
    }

    function cancelFriendOffer(uint256 tokenId) external {
        _cancelFriendOffer(msg.sender, tokenId);
    }

    /// @notice TR-6（第 2 步）：接手者帶自己的通行證付款接受
    function acceptFriendOffer(uint256 tokenId, bytes32 nullifier, uint64 expiry, bytes calldata pass) external payable {
        Ticket storage t = _requireTicket(tokenId);
        uint256 eventId = t.eventId;
        EventInfo storage e = _events[eventId];
        FriendOffer memory o = friendOffers[tokenId];
        if (o.to == address(0) || o.to != msg.sender) revert InvalidParams();
        if (t.used) revert TicketUsed();
        if (_statusOf(eventId) != Status.Drawn || block.timestamp >= e.startTime) revert WrongStatus();
        if (msg.value != o.price) revert WrongPayment();
        _verifyPass(msg.sender, nullifier, eventId, expiry, pass);
        bytes32 fromNullifier = t.holder;
        if (nullifier == fromNullifier) revert InvalidParams();
        if (!_canTransfer(eventId, fromNullifier)) revert LimitReached();
        if (held[eventId][nullifier] + pendingQty[eventId][nullifier] >= e.maxPerPerson) revert LimitReached();

        address from = _ownerOf(tokenId);
        delete friendOffers[tokenId];
        transfersUsed[eventId][fromNullifier] += 1;
        held[eventId][fromNullifier] -= 1;
        held[eventId][nullifier] += 1;
        t.holder = nullifier;
        _update(msg.sender, tokenId, address(0));

        uint256 royalty = (uint256(o.price) * e.royaltyBps) / 10_000;
        _credit(e.organizer, royalty);
        _credit(from, o.price - royalty);
        emit TicketTransferred(eventId, tokenId, fromNullifier, nullifier, from, msg.sender, o.price);
    }

    // ═════════════════════════════ 入場（CK） ═════════════════════════════

    /// @notice CK-2、CK-3：驗票錢包送出持票人的動態碼簽章，核銷票券
    function checkIn(uint256 tokenId, uint256 window, bytes calldata holderSig) external {
        _checkIn(tokenId, window, holderSig, false);
    }

    /// @notice CK-5 驗票離線模式：驗票手機離線時已在本機驗簽放行，恢復連線後補送。
    ///         入場碼時間窗放寬為 OFFLINE_MAX_DELAY（由被授權的驗票人員證明掃描時間）；持票人簽章照樣驗證。
    function checkInLate(uint256 tokenId, uint256 window, bytes calldata holderSig) external {
        _checkIn(tokenId, window, holderSig, true);
    }

    function _checkIn(uint256 tokenId, uint256 window, bytes calldata holderSig, bool late) private {
        Ticket storage t = _checkInPreconditions(tokenId, window, late);
        if (_signerOf(checkInHash(tokenId, window), holderSig) != _ownerOf(tokenId)) revert BadCheckIn();
        _markUsed(t, tokenId, window);
    }

    /// @notice CK-1 改良：持票人先用錢包簽一次「授權這支手機的入場金鑰」，之後由手機上的臨時金鑰每 30 秒簽入場碼，
    ///         錢包（例如 MetaMask）不必每 30 秒跳出簽章視窗。授權綁定票號與當下持有人：票轉手後舊授權自動失效；
    ///         授權最長 MAX_ENTRY_KEY_TTL，限制金鑰外流時的影響範圍。
    function checkInDelegated(
        uint256 tokenId,
        uint256 window,
        address entryKey,
        uint64 validUntil,
        bytes calldata holderAuth,
        bytes calldata keySig
    ) external {
        _checkInDelegated(tokenId, window, entryKey, validUntil, holderAuth, keySig, false);
    }

    /// @notice CK-5：離線放行後補送的 FT2 入場碼（授權期限以掃描當時的時間窗判斷）
    function checkInLateDelegated(
        uint256 tokenId,
        uint256 window,
        address entryKey,
        uint64 validUntil,
        bytes calldata holderAuth,
        bytes calldata keySig
    ) external {
        _checkInDelegated(tokenId, window, entryKey, validUntil, holderAuth, keySig, true);
    }

    function _checkInDelegated(
        uint256 tokenId,
        uint256 window,
        address entryKey,
        uint64 validUntil,
        bytes calldata holderAuth,
        bytes calldata keySig,
        bool late
    ) private {
        Ticket storage t = _checkInPreconditions(tokenId, window, late);
        // 授權期限的參考時間：即時核銷用現在；離線補送用掃描當時
        uint256 ref = late ? window * CHECKIN_WINDOW : block.timestamp;
        if (ref > validUntil || validUntil > ref + MAX_ENTRY_KEY_TTL) revert BadCheckIn();
        if (_signerOf(entryKeyHash(tokenId, entryKey, validUntil), holderAuth) != _ownerOf(tokenId)) revert BadCheckIn();
        if (entryKey == address(0) || _signerOf(checkInHash(tokenId, window), keySig) != entryKey) revert BadCheckIn();
        _markUsed(t, tokenId, window);
    }

    function _checkInPreconditions(uint256 tokenId, uint256 window, bool late) private view returns (Ticket storage t) {
        t = _requireTicket(tokenId);
        uint256 eventId = t.eventId;
        if (!isGate[eventId][msg.sender]) revert NotGate();
        if (_statusOf(eventId) != Status.Drawn) revert WrongStatus();
        if (t.used) revert TicketUsed();
        if (t.inPool) revert BadCheckIn();
        if (!(late ? lateWindowValid(window) : checkInWindowValid(window))) revert BadCheckIn();
    }

    function _markUsed(Ticket storage t, uint256 tokenId, uint256 window) private {
        uint256 eventId = t.eventId;
        if (_events[eventId].onePerHolder && !t.companion) {
            // 同一位真人只能入場一張；多買的票必須事先分給朋友
            if (entered[eventId][t.holder]) revert HolderEntered();
            entered[eventId][t.holder] = true;
        }
        t.used = true;
        _clearOffer(tokenId);
        emit CheckedIn(eventId, tokenId, msg.sender, window);
    }

    /// @dev EIP-191 簽章者；簽章格式錯誤時回傳 0 位址（呼叫端一律視為 BadCheckIn）
    function _signerOf(bytes32 hash, bytes calldata sig) private pure returns (address) {
        (address signer, ECDSA.RecoverError err, ) = ECDSA.tryRecover(MessageHashUtils.toEthSignedMessageHash(hash), sig);
        return err == ECDSA.RecoverError.NoError ? signer : address(0);
    }

    // ═════════════════════════════ 管理（AD） ═════════════════════════════

    /// @notice AD-1：主辦方取消可疑票券，持有人全額退款；席次回到該票區的候補池配給下一位
    function revokeTicket(uint256 tokenId, uint8 reasonCode) external {
        Ticket storage t = _requireTicket(tokenId);
        uint256 eventId = t.eventId;
        EventInfo storage e = _events[eventId];
        if (e.organizer != msg.sender) revert NotOrganizer();
        if (reasonCode == 0) revert InvalidParams();
        if (t.used) revert TicketUsed();
        uint256 price = _price(eventId, t.zone);
        if (t.inPool || _statusOf(eventId) != Status.Drawn || block.timestamp >= e.startTime || revenue[eventId] < price) revert WrongStatus();

        address holderWallet = _ownerOf(tokenId);
        bytes32 holder = t.holder;
        _clearOffer(tokenId);
        held[eventId][holder] -= 1;
        revenue[eventId] -= price;
        _refundFromEscrow(eventId, holderWallet, price);
        emit TicketRevoked(eventId, tokenId, holder, holderWallet, reasonCode);

        t.holder = bytes32(0);
        t.inPool = true;
        _update(address(this), tokenId, address(0));
        _pushPool(_lane(eventId, t.zone), tokenId, address(0));
        _matchPool(eventId, t.zone, AUTO_MATCH_STEPS);
    }

    /// @notice AD-2：提領自己的款項
    function withdraw() external nonReentrant {
        _withdraw(msg.sender);
    }

    // ═════════════════════════════ 簽章格式（第 11.5 節） ═════════════════════════════

    /// @notice 入場簽章雜湊
    function checkInHash(uint256 tokenId, uint256 window) public view returns (bytes32) {
        return keccak256(abi.encodePacked("FT_CHECKIN", tokenId, window, block.chainid, address(this)));
    }

    /// @notice 入場金鑰授權雜湊：持票人授權 entryKey 在 validUntil 前代簽這張票的入場碼
    function entryKeyHash(uint256 tokenId, address entryKey, uint64 validUntil) public view returns (bytes32) {
        return keccak256(abi.encodePacked("FT_ENTRYKEY", tokenId, entryKey, validUntil, block.chainid, address(this)));
    }

    /// @notice 離線補送可接受的時間窗：掃描時間在 OFFLINE_MAX_DELAY 內，且不是未來
    function lateWindowValid(uint256 window) public view returns (bool) {
        uint256 current = block.timestamp / CHECKIN_WINDOW;
        return window <= current + 1 && window + OFFLINE_MAX_DELAY / CHECKIN_WINDOW >= current;
    }

    function checkInWindowValid(uint256 window) public view returns (bool) {
        uint256 current = block.timestamp / CHECKIN_WINDOW;
        return window + 1 >= current && window <= current + 1;
    }

    // ═════════════════════════════ 內部 ═════════════════════════════

    function _revealExpired(EventInfo storage e) internal view returns (bool) {
        return block.timestamp > e.revealDeadline || block.number > e.drawBlock + BLOCKHASH_WINDOW;
    }

    /// @dev 依志願配位：第一志願有名額就配，否則第二志願，都沒有就留在候補
    function _allocate(uint256 eventId, EventInfo storage e, Entry storage en, uint256 position) private {
        Zone storage z = _zones[eventId][en.pref1];
        uint8 a = NONE;
        if (z.allocated < z.supply) {
            a = en.pref1;
        } else if (en.pref2 != NONE) {
            z = _zones[eventId][en.pref2];
            if (z.allocated < z.supply) a = en.pref2;
        }
        en.assigned = a;
        if (a != NONE) {
            z.allocated += 1;
            e.winners += 1;
        } else if (e.firstWait == 0) {
            e.firstWait = uint32(position + 1);
        }
    }

    function _completeDraw(uint256 eventId, EventInfo storage e) internal {
        uint256 n = _queue[_lane(eventId, 0)].length;
        e.status = Status.Drawn;
        // 候補從第一位沒配到名額的人開始（之前的人都中籤）
        uint32 head = e.firstWait == 0 ? uint32(n) : e.firstWait - 1;
        for (uint256 z; z < e.zoneCount; ++z) {
            uint256 lane = _lane(eventId, z);
            Zone storage zz = _zones[eventId][z];
            _queueHead[lane] = head;
            // 未配出的名額（登記人數不足）記為庫存，配對時才鑄造，避免一次鑄造大量票券超出 gas 上限
            unsold[lane] = zz.supply - zz.allocated;
        }
        emit DrawCompleted(eventId, e.randomness, e.winners, n - e.winners);
    }

}
