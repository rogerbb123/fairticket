// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IFairTicket {
    function register(uint256 eventId, bytes32 nullifier, uint64 expiry, bytes calldata pass) external payable;
    function leaveQueue(uint256 eventId, uint8 zone, uint256 position) external;
    function withdraw() external;
}

/// @dev 僅供測試 T-18：收款時嘗試重入 withdraw()
contract ReentrancyAttacker {
    IFairTicket public immutable target;
    uint256 public reentryAttempts;
    bool public reentrySucceeded;

    constructor(address t) {
        target = IFairTicket(t);
    }

    function register(uint256 eventId, bytes32 nullifier, uint64 expiry, bytes calldata pass) external payable {
        target.register{value: msg.value}(eventId, nullifier, expiry, pass);
    }

    function leave(uint256 eventId, uint256 position) external {
        target.leaveQueue(eventId, 0, position);
    }

    function attack() external {
        target.withdraw();
    }

    receive() external payable {
        if (reentryAttempts < 3) {
            reentryAttempts++;
            try target.withdraw() {
                reentrySucceeded = true;
            } catch {}
        }
    }
}
