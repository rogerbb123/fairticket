// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {FairTicketBase} from "./FairTicketBase.sol";

/// @title 粉絲操作的共用邏輯（以「行為人」參數取代 msg.sender）
/// @dev 主合約以 msg.sender 呼叫；代付模組 FairTicketRelay 以「簽章者」呼叫（粉絲簽名、平台付手續費）。
///      不得宣告狀態變數（儲存配置只在 FairTicketBase）。
abstract contract FairTicketActions is FairTicketBase {
    function _claim(address actor, uint256 eventId, uint256 position) internal {
        EventInfo storage e = _requireEvent(eventId);
        if (e.status != Status.Drawn) revert WrongStatus();
        Entry[] storage q = _queue[_lane(eventId, 0)];
        if (position >= q.length) revert NotWinner();
        Entry storage en = q[position];
        if (en.assigned == NONE || (block.timestamp < e.startTime && en.wallet != actor)) revert NotWinner();
        if (en.withdrawn || en.settled) revert AlreadyClaimed();
        if (held[eventId][en.nullifier] + pendingQty[eventId][en.nullifier] >= e.maxPerPerson) revert LimitReached();

        en.settled = true;
        uint8 zone = en.assigned;
        uint256 price = _price(eventId, zone);
        uint256 paid = _entryPrice(eventId, en);
        if (paid > price) _refundFromEscrow(eventId, en.wallet, paid - price);
        revenue[eventId] += price; // 預付款轉為票款，活動開始後才結算給主辦方
        bought[eventId][en.nullifier] += 1;
        uint256 tokenId = _newTicket(eventId, zone, en.nullifier, en.wallet);
        emit TicketClaimed(eventId, tokenId, position, en.nullifier, en.wallet);
    }

    function _leaveQueue(address actor, uint256 eventId, uint8 zone, uint256 position) internal {
        EventInfo storage e = _requireEvent(eventId);
        if (_statusOf(eventId) != Status.Drawn) revert WrongStatus();
        uint256 lane = _lane(eventId, zone);
        Entry[] storage q = _queue[lane];
        if (position >= q.length) revert NotWinner();
        Entry storage en = q[position];
        if (en.wallet != actor) revert NotWinner();
        if (en.withdrawn || en.settled) revert AlreadyClaimed();

        // C-4：開始後能領票的中籤名額不得再放棄。
        if (en.assigned != NONE && block.timestamp >= e.startTime &&
            held[eventId][en.nullifier] + pendingQty[eventId][en.nullifier] < e.maxPerPerson) revert WrongStatus();
        en.withdrawn = true;
        _refundFromEscrow(eventId, actor, _entryPrice(eventId, en));
        emit QueueLeft(eventId, zone, position, en.nullifier, actor);

        // 放棄中籤：該名額以主辦方原始票進入那個票區的候補池
        if (e.mode == Mode.Lottery && en.assigned != NONE) {
            uint8 az = en.assigned;
            uint256 tokenId = _newTicket(eventId, az, bytes32(0), address(0));
            _pushPool(_lane(eventId, az), tokenId, address(0));
            _matchPool(eventId, az, AUTO_MATCH_STEPS);
        }
    }

    function _releaseToPool(address actor, uint256 tokenId) internal {
        Ticket storage t = _requireTicket(tokenId);
        uint256 eventId = t.eventId;
        EventInfo storage e = _events[eventId];
        if (_ownerOf(tokenId) != actor) revert NotHolder();
        if (t.used) revert TicketUsed();
        if (_statusOf(eventId) != Status.Drawn || block.timestamp >= e.startTime) revert WrongStatus();

        bytes32 seller = t.holder;
        _clearOffer(tokenId);
        held[eventId][seller] -= 1;
        // C-3：池中保留釋出者代號，供取回與 C-1 額度返還。
        t.inPool = true;
        _update(address(this), tokenId, address(0));
        _pushPool(_lane(eventId, t.zone), tokenId, actor);
        emit TicketReleased(eventId, tokenId, seller, actor);
        _matchPool(eventId, t.zone, AUTO_MATCH_STEPS);
    }

    function _offerToFriend(address actor, uint256 tokenId, address to, uint128 price) internal {
        Ticket storage t = _requireTicket(tokenId);
        uint256 eventId = t.eventId;
        EventInfo storage e = _events[eventId];
        if (_ownerOf(tokenId) != actor) revert NotHolder();
        if (t.used) revert TicketUsed();
        if (_statusOf(eventId) != Status.Drawn || block.timestamp >= e.startTime) revert WrongStatus();
        if (_zones[eventId][t.zone].accessible) revert TransferDisabled();
        if (price > _price(eventId, t.zone)) revert PriceAboveFace();
        if (to == address(0) || to == actor) revert InvalidParams();
        if (!_canTransfer(eventId, t.holder)) revert LimitReached();
        friendOffers[tokenId] = FriendOffer({to: to, price: price});
        emit FriendOfferCreated(eventId, tokenId, to, price);
    }

    function _cancelFriendOffer(address actor, uint256 tokenId) internal {
        _requireTicket(tokenId);
        if (_ownerOf(tokenId) != actor) revert NotHolder();
        _clearOffer(tokenId);
    }

    function _withdraw(address actor) internal {
        uint256 amount = credits[actor];
        if (amount == 0) revert NothingToWithdraw();
        credits[actor] = 0;
        totalCredits -= amount;
        (bool ok, ) = payable(actor).call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit Withdrawn(actor, amount);
    }

    function _canTransfer(uint256 eventId, bytes32 holder) internal view returns (bool) {
        uint256 b = bought[eventId][holder];
        return transfersUsed[eventId][holder] < uint256(_events[eventId].transferLimit) + (b > 0 ? b - 1 : 0);
    }

    function _returnTicket(address actor, uint256 tokenId) internal {
        Ticket storage t = _requireTicket(tokenId);
        uint256 eventId = t.eventId;
        EventInfo storage e = _events[eventId];
        if (_ownerOf(tokenId) != actor) revert NotHolder();
        if (t.used) revert TicketUsed();
        if (_statusOf(eventId) != Status.Drawn || block.timestamp >= e.refundUntil || block.timestamp >= e.startTime) revert WrongStatus();
        uint256 price = _price(eventId, t.zone);
        uint256 fee = (price * e.refundFeeBps) / 10_000;
        if (revenue[eventId] < price) revert WrongStatus();

        bytes32 holder = t.holder;
        _clearOffer(tokenId);
        held[eventId][holder] -= 1;
        _restoreQuota(eventId, holder); // C-1：退票返還額度
        revenue[eventId] -= price - fee; // 手續費留在票款裡，活動開始後由主辦方結算
        returnFees[eventId][actor] += fee; // 若活動之後取消，手續費退回（refundReturnFee）
        _refundFromEscrow(eventId, actor, price - fee);
        emit TicketReturned(eventId, tokenId, holder, actor, price - fee, fee);

        t.holder = bytes32(0);
        t.inPool = true;
        _update(address(this), tokenId, address(0));
        _pushPool(_lane(eventId, t.zone), tokenId, address(0));
        _matchPool(eventId, t.zone, AUTO_MATCH_STEPS);
    }
}
