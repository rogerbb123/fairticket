// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

/// @title FairTicket 共用的型別、狀態與內部工具
/// @dev 主合約 FairTicket 與售票模組 FairTicketSales（由主合約 delegatecall 執行）都繼承這個合約。
///      **所有狀態變數只能宣告在這裡**，兩邊的儲存配置才會完全一致；子合約不得新增狀態變數。
///      售票方式：抽選（Lottery，原規格）與分批搶購（Batch）。票區（zone）在兩種方式都存在，抽選固定只有票區 0。
///      候補名單與候補池以「票區通道」（lane = eventId << 8 | zone）為單位。
abstract contract FairTicketBase is ERC721, AccessControl, ReentrancyGuard {
    // ───────────────────────────── 型別 ─────────────────────────────

    enum Status { Created, Registering, Closed, Drawing, Drawn, Cancelled }
    enum Mode { Lottery, Batch }
    enum OrderState { Pending, Filled, Refunded }

    /// @dev 建立活動的參數。分批搶購時 regStart／regEnd 代表開賣／停售時間，revealDeadline 不使用。
    struct EventParams {
        Mode    mode;
        uint16  maxPerPerson;   // 每個匿名代號最多同時持有幾張
        uint16  royaltyBps;     // 轉讓抽成（萬分比），上限 1000
        uint8   transferLimit;  // 每個匿名代號可指定轉讓幾次（買多張另有分票次數）
        bool    onePerHolder;   // 同一匿名代號只能入場一張（多買的票必須分給朋友）
        uint32  batchSecs;      // 分批搶購的批次長度（秒）
        uint64  regStart;
        uint64  regEnd;
        uint64  startTime;      // 活動開始，之後不可釋出、轉讓、取消
        uint64  revealDeadline; // 抽選：公開種子期限
    }

    struct ZoneParams {
        uint128 price;
        uint32  supply;
        bool    accessible;     // 無障礙席：需要無障礙資格通行證，每人最多本人＋1 位陪同
    }

    struct Zone {
        uint128 price;
        uint32  supply;
        uint32  issued;         // 已配出的座號數（下一張票的座號 = issued + 1）
        bool    accessible;
        uint32  allocated;      // 抽選：開獎時配給中籤者的名額
    }

    struct EventInfo {
        address organizer;
        Mode    mode;
        uint16  maxPerPerson;
        uint16  royaltyBps;
        uint8   transferLimit;
        bool    onePerHolder;
        uint8   zoneCount;
        uint32  batchSecs;
        uint64  regStart;
        uint64  regEnd;
        uint64  startTime;
        uint64  revealDeadline;
        bytes32 seedCommit;     // 抽選：keccak256(seed)
        uint256 drawBlock;      // 抽選：結束登記後第 5 個區塊
        bytes32 randomness;
        uint32  drawCursor;     // 抽選：分批排序進度
        uint32  winners;        // 抽選：中籤人數（搶購為 0）
        uint32  firstWait;      // 抽選：第一位沒配到名額的位置＋1（0 = 都有配到），候補從這裡開始
        Status  status;
        uint64  refundUntil;    // 主辦方開放的退票期限（0 = 未開放）
        uint16  refundFeeBps;   // 退票手續費（萬分比），上限 MAX_REFUND_FEE_BPS
    }

    struct Entry {
        bytes32 nullifier;
        address wallet;
        bool    withdrawn;      // 已退出候補並退款
        bool    settled;        // 已領票或已配對
        uint8   pref1;          // 第一志願票區（搶購候補＝該票區）
        uint8   pref2;          // 第二志願票區；NONE = 沒有
        uint8   assigned;       // 抽選開獎配到的票區；NONE = 沒中籤（候補）
    }

    uint8 internal constant NONE = 255;

    struct Ticket {
        uint256 eventId;
        bytes32 holder;         // C-3：持有人代號；釋出在池中時保留，原始票為 0
        bool    used;
        bool    inPool;
        bool    refunded;       // 活動取消後已退款
        uint8   zone;
        uint32  seat;           // 電腦配位的座號（票區內從 1 起算）
        bool    companion;      // 無障礙席的陪同票：不受「一人一張入場」限制
    }

    struct FriendOffer {
        address to;
        uint128 price;
    }

    /// @dev 分批搶購的訂單。結算時同一批的訂單會在陣列中被洗牌，索引不是固定的訂單編號。
    struct Order {
        bytes32    nullifier;
        address    wallet;
        uint8      zone;
        uint16     qty;
        uint32     batch;
        OrderState state;
    }

    struct Settlement {
        uint32  cursor;         // 下一筆要處理的訂單
        uint32  segEnd;         // 結算中的批次結尾（不含）；0 = 沒有進行中的批次
        uint64  anchorBlock;    // 本批亂數取自這個區塊的雜湊
        bytes32 rand;
    }

    // ───────────────────────────── 常數 ─────────────────────────────

    uint256 public constant DRAW_DELAY_BLOCKS = 5;
    uint256 public constant BLOCKHASH_WINDOW = 256;
    uint256 public constant PASS_MAX_TTL = 600;      // 通行證最長 10 分鐘（ID-4）
    uint256 public constant CHECKIN_WINDOW = 30;     // 動態碼時間窗（CK-1）
    /// @dev 入場金鑰授權最長效期。只給 15 分鐘：持票人必須在驗票口「當下」授權，
    ///      人頭不能事先把入場資格授權給買家的手機就不管（鏈下轉賣入場資格，2026-11-10 安全檢查）
    uint256 public constant MAX_ENTRY_KEY_TTL = 15 minutes;
    uint256 public constant OFFLINE_MAX_DELAY = 6 hours;  // 驗票離線模式：掃描後最晚多久要補送上鏈（CK-5）
    uint16  public constant MAX_ROYALTY_BPS = 1000;  // 10%
    uint256 public constant AUTO_MATCH_STEPS = 20;
    // 分批搶購：粉絲自己挑區，大型體育場有兩百多區；票區編號是 uint8，255 保留給 NONE，所以最多 254 區
    uint256 public constant MAX_ZONES = 254;
    // 抽選：粉絲選價位、系統配位；開獎完成時要逐一處理每個票區，維持 16 個讓開獎交易的成本可控
    uint256 internal constant MAX_LOTTERY_ZONES = 16;
    uint16  public constant MAX_PER_PERSON = 10;     // 限制單筆訂單鑄造張數，結算 gas 才可預期
    uint32  public constant MAX_BATCH_SECS = 3600;
    uint16  public constant MAX_REFUND_FEE_BPS = 1000; // 退票手續費上限 10%
    uint16  public constant MAX_ACCESSIBLE_QTY = 2;    // 無障礙席：本人＋1 位陪同

    // ───────────────────────────── 狀態（只能宣告在這裡） ─────────────────────────────

    mapping(uint256 => EventInfo) internal _events;
    mapping(uint256 => mapping(uint256 => Zone)) internal _zones;     // eventId => zone
    mapping(uint256 => Entry[]) internal _queue;                      // lane =>
    mapping(uint256 => uint32) internal _queueHead;                   // lane => 候補名單目前輪到的位置
    mapping(uint256 => mapping(bytes32 => bool)) public joined;       // lane => 匿名代號是否已登記或候補過
    mapping(uint256 => mapping(bytes32 => uint16)) public held;       // eventId => 匿名代號目前持有張數
    mapping(uint256 => mapping(bytes32 => uint16)) public bought;     // C-1：eventId => 自己買到且仍計入額度的張數（也決定分票次數）
    mapping(uint256 => mapping(bytes32 => uint16)) public transfersUsed; // eventId => 已指定轉讓次數
    mapping(uint256 => mapping(bytes32 => bool)) public entered;      // eventId => 匿名代號已入場（onePerHolder）
    mapping(uint256 => mapping(address => bool)) public isGate;
    mapping(uint256 => uint256[]) internal _pool;                     // lane => 已釋出、等待配對的票號
    mapping(uint256 => uint256) public poolHead;                      // lane =>
    mapping(uint256 => address) public poolSeller;                    // 0 代表主辦方的原始票（無人需退款）
    mapping(uint256 => Ticket) public tickets;
    mapping(uint256 => FriendOffer) public friendOffers;
    mapping(uint256 => uint256) public escrow;                        // 每場活動代管的金額
    mapping(uint256 => uint256) public revenue;                       // 已售出、尚未結算給主辦方的票款
    mapping(uint256 => uint256) public unsold;                        // lane => 抽選後尚未售出的原始席次
    mapping(address => uint256) public credits;                       // 待提領款項
    uint256 public totalCredits;
    uint256 public nextEventId = 1;
    uint256 public nextTokenId = 1;
    address public passSigner;
    // 分批搶購
    mapping(uint256 => Order[]) internal _orders;                     // eventId =>
    mapping(uint256 => mapping(uint32 => uint32)) public batchSize;   // eventId => batch => 訂單數
    mapping(uint256 => Settlement) public settlement;                 // eventId =>
    mapping(uint256 => mapping(bytes32 => uint16)) public pendingQty; // eventId => 匿名代號尚未結算的訂購張數
    // 代付（FairTicketRelay）
    mapping(address => uint256) public sigNonces;                     // 每個簽章者下一個可用的流水號
    // 退票手續費與轉讓抽成：都留在票款裡，活動開始後才結算給主辦方；活動取消時退回給當初付的人
    mapping(uint256 => mapping(address => uint256)) public returnFees; // eventId => 錢包 => 已付的退票手續費＋轉讓抽成
    // 申訴：被主辦方取消票券的次數（主辦方可據此恢復購票資格，FairTicketRelay.restoreEligibility）
    mapping(uint256 => mapping(bytes32 => uint16)) internal _revoked;  // eventId => 匿名代號 =>

    // ───────────────────────────── 事件 ─────────────────────────────

    event EventCreated(uint256 indexed eventId, address indexed organizer, EventParams params, ZoneParams[] zones, bytes32 seedCommit);
    event EventParamsUpdated(uint256 indexed eventId, uint8 zone, uint128 price, uint32 supply, uint16 maxPerPerson);
    event GateUpdated(uint256 indexed eventId, address indexed gate, bool allowed);
    event Registered(uint256 indexed eventId, uint256 position, bytes32 indexed nullifier, address indexed wallet, uint8 pref1, uint8 pref2);
    event RegistrationClosed(uint256 indexed eventId, uint256 drawBlock, uint256 entrants);
    event SeedRevealed(uint256 indexed eventId, bytes32 seed, bytes32 blockHash, bytes32 randomness);
    event DrawProgress(uint256 indexed eventId, uint256 cursor, uint256 total);
    event DrawCompleted(uint256 indexed eventId, bytes32 randomness, uint256 winners, uint256 waitlist);
    event TicketClaimed(uint256 indexed eventId, uint256 indexed tokenId, uint256 position, bytes32 indexed nullifier, address wallet);
    event QueueLeft(uint256 indexed eventId, uint8 zone, uint256 position, bytes32 indexed nullifier, address indexed wallet);
    event QueueJoined(uint256 indexed eventId, uint8 zone, uint256 position, bytes32 indexed nullifier, address indexed wallet);
    // C-3：尚未配對的票由釋出者取回。
    event TicketReclaimed(uint256 indexed eventId, uint256 indexed tokenId, bytes32 indexed nullifier, address wallet);
    event TicketReleased(uint256 indexed eventId, uint256 indexed tokenId, bytes32 indexed nullifier, address seller);
    event TicketMatched(uint256 indexed eventId, uint256 indexed tokenId, uint256 position, bytes32 indexed nullifier, address buyer, address seller);
    event FriendOfferCreated(uint256 indexed eventId, uint256 indexed tokenId, address indexed to, uint128 price);
    event FriendOfferCancelled(uint256 indexed eventId, uint256 indexed tokenId);
    event TicketTransferred(uint256 indexed eventId, uint256 indexed tokenId, bytes32 fromNullifier, bytes32 indexed toNullifier, address from, address to, uint128 price);
    event CheckedIn(uint256 indexed eventId, uint256 indexed tokenId, address indexed gate, uint256 window);
    /// @dev wallet：被取消時的持票錢包（讓本人查得到並提出申訴）
    event TicketRevoked(uint256 indexed eventId, uint256 indexed tokenId, bytes32 indexed nullifier, address wallet, uint8 reasonCode);
    event EventCancelled(uint256 indexed eventId, bool byOrganizer);
    event Refunded(uint256 indexed eventId, address indexed to, uint256 amount);
    event RevenueSettled(uint256 indexed eventId, address indexed organizer, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);
    event PassSignerUpdated(address indexed oldSigner, address indexed newSigner);
    // 分批搶購
    event Ordered(uint256 indexed eventId, bytes32 indexed nullifier, address indexed wallet, uint8 zone, uint16 qty, uint32 batch);
    event BatchAnchored(uint256 indexed eventId, uint32 batch, uint256 anchorBlock, uint256 orders);
    event BatchRandomness(uint256 indexed eventId, uint32 batch, bytes32 blockHash, bytes32 randomness);
    event OrderFilled(uint256 indexed eventId, bytes32 indexed nullifier, address indexed wallet, uint8 zone, uint16 qty, uint32 batch, uint256 firstTokenId);
    event OrderRefunded(uint256 indexed eventId, bytes32 indexed nullifier, address indexed wallet, uint8 zone, uint16 qty, uint32 batch);
    event BatchSettled(uint256 indexed eventId, uint32 batch);
    // 退票期
    event RefundWindowOpened(uint256 indexed eventId, uint64 until, uint16 feeBps, uint8 reasonCode);
    event ActionRelayed(address indexed signer, uint8 kind, uint256 nonce, address relayer);
    event TicketReturned(uint256 indexed eventId, uint256 indexed tokenId, bytes32 indexed nullifier, address wallet, uint256 refund, uint256 fee);
    /// @dev 申訴成功：主辦方歸還被取消者的一張額度
    event EligibilityRestored(uint256 indexed eventId, bytes32 indexed nullifier, address indexed organizer);

    // ───────────────────────────── 錯誤（第 11.6 節＋補充） ─────────────────────────────

    error InvalidPass();
    error AlreadyJoined();
    error WrongStatus();
    error WrongPayment();
    error PriceAboveFace();
    error NotWinner();
    error NotHolder();
    error TicketUsed();
    error BadCheckIn();
    error NotGate();
    error TransferDisabled();
    error SeedMismatch();
    // 規格書未列出、實作需要的補充錯誤
    error InvalidParams();
    error NotOrganizer();
    error LimitReached();
    error AlreadyClaimed();
    error NothingToWithdraw();
    error UnknownEvent();
    error TransferFailed();
    error SoldOut();
    error HolderEntered();
    error BadSignature();

    constructor() ERC721("FairTicket", "FTIX") {}

    // ═════════════════════════════ 鎖住標準轉帳（TR-5） ═════════════════════════════

    function transferFrom(address, address, uint256) public pure override {
        revert TransferDisabled();
    }

    function safeTransferFrom(address, address, uint256, bytes memory) public pure override {
        revert TransferDisabled();
    }

    function approve(address, uint256) public pure override {
        revert TransferDisabled();
    }

    function setApprovalForAll(address, bool) public pure override {
        revert TransferDisabled();
    }

    function supportsInterface(bytes4 interfaceId) public view override(ERC721, AccessControl) returns (bool) {
        return super.supportsInterface(interfaceId);
    }

    // ═════════════════════════════ 內部工具 ═════════════════════════════

    modifier onlyOrganizer(uint256 eventId) {
        if (_events[eventId].organizer == address(0)) revert UnknownEvent();
        if (_events[eventId].organizer != msg.sender) revert NotOrganizer();
        _;
    }


    function _lane(uint256 eventId, uint256 zone) internal pure returns (uint256) {
        return (eventId << 8) | zone;
    }

    function _requireEvent(uint256 eventId) internal view returns (EventInfo storage e) {
        e = _events[eventId];
        if (e.organizer == address(0)) revert UnknownEvent();
    }

    function _requireTicket(uint256 tokenId) internal view returns (Ticket storage t) {
        t = tickets[tokenId];
        if (t.eventId == 0) revert NotHolder();
    }

    /// @dev 依時間推算的狀態：抽選在登記開始後視為 Registering；分批搶購開賣後即為 Drawn（票券有效、可轉讓與入場）
    function _statusOf(uint256 eventId) internal view returns (Status) {
        EventInfo storage e = _events[eventId];
        if (e.status == Status.Created && block.timestamp >= e.regStart) {
            return e.mode == Mode.Batch ? Status.Drawn : Status.Registering;
        }
        return e.status;
    }

    function _price(uint256 eventId, uint256 zone) internal view returns (uint256) {
        return _zones[eventId][zone].price;
    }

    /// @dev 這筆登記／候補預付的金額：志願中最高的票價（配到較便宜的票區時退差額）
    function _entryPrice(uint256 eventId, Entry storage en) internal view returns (uint256 p) {
        p = _price(eventId, en.pref1);
        if (en.pref2 != NONE) {
            uint256 p2 = _price(eventId, en.pref2);
            if (p2 > p) p = p2;
        }
    }

    function _passHash(address wallet, bytes32 nullifier, uint256 eventId, uint64 expiry) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("FT_PASS", wallet, nullifier, eventId, expiry, block.chainid, address(this)));
    }

    function _verifyPass(address wallet, bytes32 nullifier, uint256 eventId, uint64 expiry, bytes calldata pass) internal view {
        _verifySigned(_passHash(wallet, nullifier, eventId, expiry), nullifier, expiry, pass);
    }

    /// @dev 無障礙資格通行證：身分驗證服務確認資格後另外簽發，格式與一般通行證相同但前綴為 FT_ACCESS
    function _verifyAccessPass(address wallet, bytes32 nullifier, uint256 eventId, uint64 expiry, bytes calldata pass) internal view {
        bytes32 h = keccak256(abi.encodePacked("FT_ACCESS", wallet, nullifier, eventId, expiry, block.chainid, address(this)));
        _verifySigned(h, nullifier, expiry, pass);
    }

    /// @dev 依票區選擇要驗哪一種通行證
    function _verifyZonePass(uint256 eventId, uint256 zone, bytes32 nullifier, uint64 expiry, bytes calldata pass) internal view {
        if (_zones[eventId][zone].accessible) _verifyAccessPass(msg.sender, nullifier, eventId, expiry, pass);
        else _verifyPass(msg.sender, nullifier, eventId, expiry, pass);
    }

    function _verifySigned(bytes32 h, bytes32 nullifier, uint64 expiry, bytes calldata pass) private view {
        if (nullifier == bytes32(0)) revert InvalidPass();
        if (expiry < block.timestamp || expiry > block.timestamp + PASS_MAX_TTL) revert InvalidPass();
        (address signer, ECDSA.RecoverError err, ) = ECDSA.tryRecover(MessageHashUtils.toEthSignedMessageHash(h), pass);
        if (err != ECDSA.RecoverError.NoError || signer != passSigner) revert InvalidPass();
    }

    /// @dev 新票券配下一個座號（電腦配位）。holder 為 0 時票券進入合約保管（候補池）
    function _newTicket(uint256 eventId, uint8 zone, bytes32 holder, address to) internal returns (uint256 tokenId) {
        Zone storage z = _zones[eventId][zone];
        uint32 seat = ++z.issued;
        tokenId = nextTokenId++;
        bool pooled = holder == bytes32(0);
        tickets[tokenId] = Ticket({eventId: eventId, holder: holder, used: false, inPool: pooled, refunded: false, zone: zone, seat: seat, companion: false});
        if (!pooled) held[eventId][holder] += 1;
        _mint(pooled ? address(this) : to, tokenId);
    }

    /// @dev C-1：每場累計額度，受讓持票與未結算訂單也占額度。
    function _quota(uint256 eventId, bytes32 n) internal view returns (uint256) {
        return _counted(eventId, n) + pendingQty[eventId][n];
    }

    function _counted(uint256 eventId, bytes32 n) internal view returns (uint256) {
        uint256 h = held[eventId][n];
        uint256 b = bought[eventId][n];
        return h > b ? h : b;
    }

    /// @dev C-1：非指定路徑離開時返還額度，不返還轉讓次數。
    function _restoreQuota(uint256 eventId, bytes32 n) internal {
        if (bought[eventId][n] > 0) bought[eventId][n] -= 1;
    }

    function _pushPool(uint256 lane, uint256 tokenId, address seller) internal {
        poolSeller[tokenId] = seller;
        _pool[lane].push(tokenId);
    }

    /// @dev 依序把池中的票配給該票區候補名單的下一位。跳過已退出者；已達上限者自動退款。
    function _matchPool(uint256 eventId, uint8 zone, uint256 maxSteps) internal {
        EventInfo storage e = _events[eventId];
        if (block.timestamp >= e.startTime) return;
        uint256 lane = _lane(eventId, zone);
        uint256 price = _price(eventId, zone);
        Entry[] storage q = _queue[e.mode == Mode.Lottery ? _lane(eventId, 0) : lane];
        uint256[] storage pool = _pool[lane];
        uint256 ph = poolHead[lane];
        uint256 qh = _queueHead[lane];
        uint256 steps;
        while (steps < maxSteps && (ph < pool.length || unsold[lane] > 0) && qh < q.length) {
            ++steps;
            Entry storage en = q[qh];
            if (en.withdrawn || en.settled || en.assigned != NONE || (en.pref1 != zone && en.pref2 != zone)) {
                ++qh;
                continue;
            }
            uint256 paid = _entryPrice(eventId, en);
            if (_quota(eventId, en.nullifier) >= e.maxPerPerson) {
                en.withdrawn = true;
                _refundFromEscrow(eventId, en.wallet, paid);
                emit QueueLeft(eventId, zone, qh, en.nullifier, en.wallet);
                ++qh;
                continue;
            }
            uint256 tokenId;
            address seller;
            en.settled = true;
            bought[eventId][en.nullifier] += 1;
            if (ph < pool.length) {
                tokenId = pool[ph];
                ++ph;
                seller = poolSeller[tokenId];
                Ticket storage t = tickets[tokenId];
                if (seller != address(0)) _restoreQuota(eventId, t.holder);
                t.holder = en.nullifier;
                t.inPool = false;
                t.companion = false;
                held[eventId][en.nullifier] += 1;
                _update(en.wallet, tokenId, address(0));
            } else {
                unsold[lane] -= 1;
                tokenId = _newTicket(eventId, zone, en.nullifier, en.wallet);
            }

            if (paid > price) _refundFromEscrow(eventId, en.wallet, paid - price); // 配到較便宜的志願：退差額
            // 原始票：候補者的預付款轉為票款；轉售：以原價付給賣家（扣抽成）
            if (seller == address(0)) revenue[eventId] += price;
            else _paySeller(eventId, seller, price);
            emit TicketMatched(eventId, tokenId, qh, en.nullifier, en.wallet, seller);
            ++qh;
        }
        poolHead[lane] = ph;
        _queueHead[lane] = uint32(qh);
    }

    /// @dev 轉售款（已在 escrow 中）付給賣家：原價扣抽成。抽成不直接給主辦方，而是留在票款（revenue），
    ///      活動開始後由 settleRevenue 結算；活動取消時由 refundReturnFee 退回賣家（與退票手續費相同）。
    function _paySeller(uint256 eventId, address seller, uint256 amount) internal {
        uint256 royalty = (amount * _events[eventId].royaltyBps) / 10_000;
        revenue[eventId] += royalty;
        returnFees[eventId][seller] += royalty;
        escrow[eventId] -= amount - royalty;
        _credit(seller, amount - royalty);
    }

    function _clearOffer(uint256 tokenId) internal {
        if (friendOffers[tokenId].to != address(0)) {
            delete friendOffers[tokenId];
            emit FriendOfferCancelled(tickets[tokenId].eventId, tokenId);
        }
    }

    function _refundFromEscrow(uint256 eventId, address to, uint256 amount) internal {
        escrow[eventId] -= amount;
        _credit(to, amount);
        emit Refunded(eventId, to, amount);
    }

    function _credit(address to, uint256 amount) internal {
        if (amount == 0) return;
        credits[to] += amount;
        totalCredits += amount;
    }
}
