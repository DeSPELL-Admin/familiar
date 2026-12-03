// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {FixedPoint96} from "@uniswap/v4-core/src/libraries/FixedPoint96.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";

import {V4PoolAdapter} from "./adapters/V4PoolAdapter.sol";
import {FamiliarLimits} from "./libraries/FamiliarLimits.sol";
import {FamiliarHookData} from "./libraries/FamiliarHookData.sol";
import {IFamiliarVault} from "./interfaces/IFamiliarVault.sol";

/// @title FamiliarVault
/// @notice One user's liquidity vault, managed by that user's agent within the limits of the current tier.
///
/// Roles:
/// - Owner (the user): deposits, withdraws (always to the owner), sets the tier and the tier ceiling directly, picks the
///   agent, moves the range freely, and signs EIP-712 approvals for over-limit moves.
/// - Agent (the user's own agent wallet): moves the range. Alone only within the tier's limits; beyond them only with
///   the owner's signature. Cannot withdraw or change any setting.
/// - Scorer (one per deployment): moves the tier by the track record, up one step at a time to the ceiling, or down;
///   and lowers it when the owner asks in chat. Cannot move funds.
///
/// The vault holds a single position and moves it whole. Limits come from FamiliarLimits, the same library
/// FamiliarHook runs inside the pool.
contract FamiliarVault is V4PoolAdapter, EIP712, ReentrancyGuard, IFamiliarVault {
    using SafeERC20 for IERC20;

    /// @notice EIP-712 type the owner signs to approve one move that is over the agent's limits.
    bytes32 public constant REBALANCE_TYPEHASH = keccak256(
        "Rebalance(int24 tickLower,int24 tickUpper,bool zeroForOne,uint256 amountIn,uint256 minAmountOut,uint256 nonce,uint256 deadline)"
    );

    enum Mover {
        Agent,
        Owner,
        Signature
    }

    enum TierSource {
        Owner,
        Score,
        OwnerRequest
    }

    error NotOwner();
    error NotAgent();
    error NotScorer();
    error NotFactory();
    error SignatureExpired(uint256 deadline);
    error InvalidSignature();
    error InvalidShare(uint256 shareBps);
    error TierRaiseNotAllowed(uint8 tier, uint8 ceiling);
    error TierNotLowered(uint8 newTier, uint8 tier);

    event Deposited(uint256 amount0, uint256 amount1);
    event Withdrawn(uint256 shareBps, uint256 amount0, uint256 amount1);
    event Rebalanced(
        int24 fromLower,
        int24 fromUpper,
        int24 toLower,
        int24 toUpper,
        uint256 swapValue,
        uint256 vaultValue,
        Mover indexed mover
    );
    event TierChanged(uint8 from, uint8 to, TierSource indexed source);
    event TierCeilingChanged(uint8 from, uint8 to);
    event AgentChanged(address indexed from, address indexed to);

    address public immutable owner;
    address public immutable scorer;
    address public immutable factory;
    uint32 internal immutable cooldown1;
    uint32 internal immutable cooldown2;
    uint32 internal immutable cooldown3;

    address public agent;
    /// @notice Current tier, 0 to 3. Starts at 0: every move needs a signature until the record or the owner raises it.
    uint8 public tier;
    /// @notice Highest tier the scorer may raise to (the preset). The owner may set the tier above it.
    uint8 public tierCeiling;
    /// @notice Who changed the tier last.
    TierSource public tierSource;
    /// @notice Time of the last range move (0 if none).
    uint64 public lastMoveAt;
    /// @notice Nonce the next signed move must carry.
    uint256 public nonce;

    modifier onlyOwner() {
        _onlyOwner();
        _;
    }

    modifier onlyScorer() {
        _onlyScorer();
        _;
    }

    constructor(
        IPoolManager manager,
        PoolKey memory key,
        int24 lower,
        int24 upper,
        address owner_,
        address agent_,
        address scorer_,
        uint8 tierCeiling_,
        uint32[3] memory cooldowns_
    ) V4PoolAdapter(manager, key, lower, upper) EIP712("FamiliarVault", "1") {
        if (tierCeiling_ > FamiliarLimits.MAX_TIER) {
            revert FamiliarLimits.InvalidTier(tierCeiling_);
        }
        owner = owner_;
        agent = agent_;
        scorer = scorer_;
        factory = msg.sender;
        tierCeiling = tierCeiling_;
        (cooldown1, cooldown2, cooldown3) = (cooldowns_[0], cooldowns_[1], cooldowns_[2]);
        emit AgentChanged(address(0), agent_);
    }

    // ---------------------------------------------------------------- funds

    /// @notice Pulls tokens from the owner and adds every idle token that fits into the current range.
    function deposit(uint256 amount0, uint256 amount1) external onlyOwner nonReentrant {
        if (amount0 != 0) IERC20(token0()).safeTransferFrom(msg.sender, address(this), amount0);
        if (amount1 != 0) IERC20(token1()).safeTransferFrom(msg.sender, address(this), amount1);
        _poolAdd(_context(FamiliarHookData.Action.Deposit, true, 0, 0));
        emit Deposited(amount0, amount1);
    }

    /// @notice Adds the tokens the factory sent at creation to the range. The owner uses `deposit` (with zero amounts to
    /// put idle tokens to work).
    function addIdle() external nonReentrant {
        if (msg.sender != factory) revert NotFactory();
        uint256 amount0 = IERC20(token0()).balanceOf(address(this));
        uint256 amount1 = IERC20(token1()).balanceOf(address(this));
        _poolAdd(_context(FamiliarHookData.Action.Deposit, true, 0, 0));
        emit Deposited(amount0, amount1);
    }

    /// @notice Sends `shareBps` of the vault (position, idle tokens and collected fees) to the owner.
    function withdraw(uint256 shareBps) external onlyOwner nonReentrant returns (uint256 amount0, uint256 amount1) {
        if (shareBps == 0 || shareBps > FamiliarLimits.BPS) revert InvalidShare(shareBps);
        IERC20 t0 = IERC20(token0());
        IERC20 t1 = IERC20(token1());
        uint256 idle0 = t0.balanceOf(address(this));
        uint256 idle1 = t1.balanceOf(address(this));
        (uint256 fees0, uint256 fees1) = _poolRemove(shareBps, _context(FamiliarHookData.Action.Withdraw, true, 0, 0));
        // Removed principal goes out whole; idle tokens and fees (which belong to the whole position) go out pro rata.
        uint256 principal0 = t0.balanceOf(address(this)) - idle0 - fees0;
        uint256 principal1 = t1.balanceOf(address(this)) - idle1 - fees1;
        amount0 = principal0 + (idle0 + fees0) * shareBps / FamiliarLimits.BPS;
        amount1 = principal1 + (idle1 + fees1) * shareBps / FamiliarLimits.BPS;
        if (amount0 != 0) t0.safeTransfer(owner, amount0);
        if (amount1 != 0) t1.safeTransfer(owner, amount1);
        emit Withdrawn(shareBps, amount0, amount1);
    }

    // ---------------------------------------------------------------- moves

    /// @notice Moves the whole position to [newLower, newUpper], with an optional rebalancing swap first.
    /// From the agent it must fit the tier's limits; from the owner it always passes.
    function rebalance(int24 newLower, int24 newUpper, SwapIntent calldata swap) external nonReentrant {
        Mover mover;
        if (msg.sender == owner) mover = Mover.Owner;
        else if (msg.sender == agent) mover = Mover.Agent;
        else revert NotAgent();
        _move(newLower, newUpper, swap, mover);
    }

    /// @notice Moves the range with the owner's EIP-712 approval, which lifts the tier's limits for this one move.
    /// The signature binds the range, the swap, the vault (domain), the chain id (domain), a nonce and a deadline.
    function rebalanceWithSignature(
        int24 newLower,
        int24 newUpper,
        SwapIntent calldata swap,
        uint256 deadline,
        bytes calldata signature
    ) external nonReentrant {
        if (msg.sender != owner && msg.sender != agent) revert NotAgent();
        if (block.timestamp > deadline) revert SignatureExpired(deadline);
        uint256 n = nonce;
        if (!SignatureChecker.isValidSignatureNow(
                owner, rebalanceDigest(newLower, newUpper, swap, n, deadline), signature
            )) {
            revert InvalidSignature();
        }
        nonce = n + 1;
        _move(newLower, newUpper, swap, Mover.Signature);
    }

    /// @notice What the agent's move would run into, without sending it: the ABI-encoded FamiliarLimits error a
    /// `rebalance` from the agent would revert with (empty when it fits), and the values the check used.
    function previewRebalance(int24 newLower, int24 newUpper, SwapIntent calldata swap)
        external
        view
        returns (bytes memory violation, uint256 swapValue, uint256 vaultValue)
    {
        (swapValue, vaultValue) = _valuation(swap);
        violation = FamiliarLimits.check(limit(), _moveFacts(newLower, newUpper, swapValue, vaultValue));
    }

    /// @notice EIP-712 digest the owner signs to approve one move.
    function rebalanceDigest(int24 newLower, int24 newUpper, SwapIntent calldata swap, uint256 nonce_, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    REBALANCE_TYPEHASH,
                    newLower,
                    newUpper,
                    swap.zeroForOne,
                    swap.amountIn,
                    swap.minAmountOut,
                    nonce_,
                    deadline
                )
            )
        );
    }

    /// @notice EIP-712 domain separator (name "FamiliarVault", version "1", this chain, this vault).
    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    // ---------------------------------------------------------------- tier

    /// @notice The owner sets any tier, 0 to 3, including above the ceiling.
    function setTier(uint8 newTier) external onlyOwner {
        _setTier(newTier, TierSource.Owner);
    }

    /// @notice The owner sets the highest tier the record can reach (the preset).
    function setTierCeiling(uint8 newCeiling) external onlyOwner {
        if (newCeiling > FamiliarLimits.MAX_TIER) revert FamiliarLimits.InvalidTier(newCeiling);
        emit TierCeilingChanged(tierCeiling, newCeiling);
        tierCeiling = newCeiling;
    }

    /// @notice The scorer moves the tier by the record: up one step, never above the ceiling; or down any amount.
    function setTierByScore(uint8 newTier) external onlyScorer {
        uint8 current = tier;
        if (newTier > current && (newTier != current + 1 || newTier > tierCeiling)) {
            revert TierRaiseNotAllowed(newTier, tierCeiling);
        }
        _setTier(newTier, TierSource.Score);
    }

    /// @notice The scorer lowers the tier because the owner asked in chat. It can only lower.
    function lowerTierForOwner(uint8 newTier) external onlyScorer {
        if (newTier >= tier) revert TierNotLowered(newTier, tier);
        _setTier(newTier, TierSource.OwnerRequest);
    }

    /// @notice The owner picks the agent wallet (zero disables the agent).
    function setAgent(address newAgent) external onlyOwner {
        emit AgentChanged(agent, newAgent);
        agent = newAgent;
    }

    // ---------------------------------------------------------------- views

    /// @notice The current tier's limits.
    function limit() public view returns (FamiliarLimits.Limit memory) {
        return FamiliarLimits.limitOf(tier, cooldowns());
    }

    /// @notice Tier 1, 2 and 3 cooldowns in seconds.
    function cooldowns() public view returns (uint32[3] memory) {
        return [cooldown1, cooldown2, cooldown3];
    }

    /// @notice Earliest time the agent may move alone again under the current tier.
    function readyAt() external view returns (uint64) {
        return lastMoveAt == 0 ? 0 : lastMoveAt + limit().cooldown;
    }

    /// @notice Tokens in the vault (position at the current price plus idle; uncollected fees excluded) and their
    /// value in token1.
    function totalValue() external view returns (uint256 amount0, uint256 amount1, uint256 valueInToken1) {
        uint160 sqrtPriceX96 = _sqrtPriceX96();
        (amount0, amount1) = _holdings(sqrtPriceX96);
        valueInToken1 = _toToken1(amount0, sqrtPriceX96) + amount1;
    }

    // ---------------------------------------------------------------- internal

    function _move(int24 newLower, int24 newUpper, SwapIntent calldata swap, Mover mover) private {
        bool approved = mover != Mover.Agent;
        (uint256 swapValue, uint256 vaultValue) = _valuation(swap);
        bytes memory violation =
            approved ? bytes("") : FamiliarLimits.check(limit(), _moveFacts(newLower, newUpper, swapValue, vaultValue));
        (int24 fromLower, int24 fromUpper) = (tickLower, tickUpper);

        _poolMove(newLower, newUpper, swap, _context(FamiliarHookData.Action.Move, approved, swapValue, vaultValue));
        // The vault's own enforcement of the same check runs after the pool call on purpose. On a FamiliarHook pool the
        // hook has already rejected an over-limit move inside the pool, against its own records; on any other pool
        // this line is the guard. Either way a revert undoes the whole move.
        FamiliarLimits.enforce(violation);

        lastMoveAt = uint64(block.timestamp);
        emit Rebalanced(fromLower, fromUpper, newLower, newUpper, swapValue, vaultValue, mover);
    }

    function _moveFacts(int24 newLower, int24 newUpper, uint256 swapValue, uint256 vaultValue)
        private
        view
        returns (FamiliarLimits.Move memory)
    {
        return FamiliarLimits.Move({
            fromLower: tickLower,
            fromUpper: tickUpper,
            toLower: newLower,
            toUpper: newUpper,
            swapValue: swapValue,
            vaultValue: vaultValue,
            lastMoveAt: lastMoveAt,
            at: uint64(block.timestamp)
        });
    }

    /// @dev Swap input value and vault value, both in token1 at the current pool price.
    function _valuation(SwapIntent calldata swap) private view returns (uint256 swapValue, uint256 vaultValue) {
        uint160 sqrtPriceX96 = _sqrtPriceX96();
        (uint256 amount0, uint256 amount1) = _holdings(sqrtPriceX96);
        vaultValue = _toToken1(amount0, sqrtPriceX96) + amount1;
        swapValue = swap.zeroForOne ? _toToken1(swap.amountIn, sqrtPriceX96) : swap.amountIn;
    }

    function _holdings(uint160 sqrtPriceX96) private view returns (uint256 amount0, uint256 amount1) {
        (amount0, amount1) = _positionAmounts(sqrtPriceX96);
        amount0 += IERC20(token0()).balanceOf(address(this));
        amount1 += IERC20(token1()).balanceOf(address(this));
    }

    function _toToken1(uint256 amount0, uint160 sqrtPriceX96) private pure returns (uint256) {
        return FullMath.mulDiv(FullMath.mulDiv(amount0, sqrtPriceX96, FixedPoint96.Q96), sqrtPriceX96, FixedPoint96.Q96);
    }

    function _onlyOwner() private view {
        if (msg.sender != owner) revert NotOwner();
    }

    function _onlyScorer() private view {
        if (msg.sender != scorer) revert NotScorer();
    }

    function _setTier(uint8 newTier, TierSource source) private {
        if (newTier > FamiliarLimits.MAX_TIER) revert FamiliarLimits.InvalidTier(newTier);
        emit TierChanged(tier, newTier, source);
        tier = newTier;
        tierSource = source;
    }

    function _context(FamiliarHookData.Action action, bool approved, uint256 swapValue, uint256 vaultValue)
        private
        pure
        returns (bytes memory)
    {
        return FamiliarHookData.encode(
            FamiliarHookData.Data({action: action, approved: approved, swapValue: swapValue, vaultValue: vaultValue})
        );
    }
}
