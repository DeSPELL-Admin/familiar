// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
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
///   and lowers the tier or the ceiling when the owner asks in chat. Cannot move funds or raise the ceiling.
///
/// The vault holds a single position and moves it whole. Limits come from FamiliarLimits, the same library
/// FamiliarHook runs inside the pool.
contract FamiliarVault is V4PoolAdapter, EIP712, ReentrancyGuard, IFamiliarVault {
    using SafeERC20 for IERC20;

    /// @notice EIP-712 type the owner signs to approve one move that is over the agent's limits. It binds the range the
    /// vault is in (from) and the nonce, which every move uses up, so an approval holds only until the vault next moves.
    bytes32 public constant REBALANCE_TYPEHASH = keccak256(
        "Rebalance(int24 fromLower,int24 fromUpper,int24 tickLower,int24 tickUpper,bool zeroForOne,uint256 amountIn,uint256 minAmountOut,uint160 minSqrtPriceX96,uint160 maxSqrtPriceX96,uint256 nonce,uint256 deadline)"
    );

    /// @notice One range move.
    struct MoveRequest {
        /// New range.
        int24 tickLower;
        int24 tickUpper;
        /// Rebalancing swap before adding to the new range (`amountIn` 0 for none).
        SwapIntent swap;
        /// Pool price window (sqrt price, Q64.96, inclusive) the sender accepts when the move starts. Like
        /// `minAmountOut` for the swap, it stops a move into a price someone pushed just before it.
        uint160 minSqrtPriceX96;
        uint160 maxSqrtPriceX96;
    }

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
    error CeilingNotLowered(uint8 newCeiling, uint8 ceiling);
    error PriceOutsideWindow(uint160 sqrtPriceX96, uint160 minSqrtPriceX96, uint160 maxSqrtPriceX96);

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
    event NonceInvalidated(uint256 nonce);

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
    /// @dev Values inside the check are token1 amounts times 2^64, so the share keeps its precision for small balances.
    uint256 private constant Q64 = 1 << 64;

    /// @notice Nonce the next signed move must carry. Every move (agent's, owner's or signed) and `invalidateNonce` use
    /// one.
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

    /// @notice Moves the whole position to the new range, with an optional rebalancing swap first.
    /// From the agent it must fit the tier's limits; from the owner it always passes.
    function rebalance(MoveRequest calldata m) external nonReentrant {
        Mover mover;
        if (msg.sender == owner) mover = Mover.Owner;
        else if (msg.sender == agent) mover = Mover.Agent;
        else revert NotAgent();
        _move(m, mover);
    }

    /// @notice Moves the range with the owner's EIP-712 approval, which lifts the tier's limits for this one move.
    /// The signature binds the current and new range, the swap, the price window, the vault and chain id (domain), a
    /// nonce and a deadline.
    function rebalanceWithSignature(MoveRequest calldata m, uint256 deadline, bytes calldata signature)
        external
        nonReentrant
    {
        if (msg.sender != owner && msg.sender != agent) revert NotAgent();
        if (block.timestamp > deadline) revert SignatureExpired(deadline);
        if (!SignatureChecker.isValidSignatureNow(owner, rebalanceDigest(m, nonce, deadline), signature)) {
            revert InvalidSignature();
        }
        _move(m, Mover.Signature);
    }

    /// @notice Voids every signed move not used yet.
    function invalidateNonce() external onlyOwner {
        emit NonceInvalidated(nonce++);
    }

    /// @notice What the agent's move would run into, without sending it. Reverts like `rebalance` on a bad range or a
    /// price outside the window; otherwise returns the ABI-encoded FamiliarLimits error the agent's `rebalance` would
    /// revert with (empty when it fits) and the values the check used, in token1 (swap rounded up, vault down).
    /// Pool-side failures (the hook's own record, slippage, nothing to add) show only in a simulated `rebalance`.
    function previewRebalance(MoveRequest calldata m)
        external
        view
        returns (bytes memory violation, uint256 swapValue, uint256 vaultValue)
    {
        _precheck(m);
        (uint256 swapX64, uint256 vaultX64) = _valuation(m.swap);
        violation = _violation(m, swapX64, vaultX64);
        (swapValue, vaultValue) = _inToken1(swapX64, vaultX64);
    }

    /// @notice EIP-712 digest the owner signs to approve move `m` from the vault's current range.
    function rebalanceDigest(MoveRequest calldata m, uint256 nonce_, uint256 deadline) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                bytes.concat(
                    abi.encode(REBALANCE_TYPEHASH, tickLower, tickUpper, m.tickLower, m.tickUpper, m.swap.zeroForOne),
                    abi.encode(
                        m.swap.amountIn, m.swap.minAmountOut, m.minSqrtPriceX96, m.maxSqrtPriceX96, nonce_, deadline
                    )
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

    /// @notice The owner sets the highest tier the record can reach (the preset). Lowering it drops a higher tier to the
    /// new ceiling at once; raising it leaves the tier alone.
    function setTierCeiling(uint8 newCeiling) external onlyOwner {
        _setCeiling(newCeiling, TierSource.Owner);
    }

    /// @notice The scorer lowers the ceiling (a more careful preset) because the owner asked in chat. It can only lower.
    function lowerCeilingForOwner(uint8 newCeiling) external onlyScorer {
        if (newCeiling >= tierCeiling) revert CeilingNotLowered(newCeiling, tierCeiling);
        _setCeiling(newCeiling, TierSource.OwnerRequest);
    }

    /// @notice The scorer moves the tier by the record: up one step, never above the ceiling; or down any amount.
    /// The same tier again changes nothing (and keeps who set it).
    function setTierByScore(uint8 newTier) external onlyScorer {
        uint8 current = tier;
        if (newTier == current) return;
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

    /// @notice Earliest time the agent may move alone again under the current tier (0: now). At tier 0 the agent
    /// never moves alone, so this is type(uint64).max.
    function readyAt() external view returns (uint64) {
        FamiliarLimits.Limit memory l = limit();
        if (l.moveMultiple == 0) return type(uint64).max;
        return lastMoveAt == 0 ? 0 : lastMoveAt + l.cooldown;
    }

    /// @notice Tokens in the vault (position at the current price plus idle; uncollected fees excluded) and their
    /// value in token1.
    function totalValue() external view returns (uint256 amount0, uint256 amount1, uint256 valueInToken1) {
        uint160 sqrtPriceX96 = _sqrtPriceX96();
        (amount0, amount1) = _holdings(sqrtPriceX96);
        valueInToken1 = _token0ValueX64(amount0, sqrtPriceX96, false) / Q64 + amount1;
    }

    // ---------------------------------------------------------------- internal

    function _move(MoveRequest calldata m, Mover mover) private {
        _precheck(m);
        bool approved = mover != Mover.Agent;
        (uint256 swapX64, uint256 vaultX64) = _valuation(m.swap);
        bytes memory violation = approved ? bytes("") : _violation(m, swapX64, vaultX64);
        (int24 fromLower, int24 fromUpper) = (tickLower, tickUpper);
        nonce++; // any move ends the owner's pending approvals

        _poolMove(m.tickLower, m.tickUpper, m.swap, _context(FamiliarHookData.Action.Move, approved, swapX64, vaultX64));
        // The vault's own enforcement of the same check runs after the pool call on purpose. On a FamiliarHook pool the
        // hook has already rejected an over-limit move inside the pool, against its own records; on any other pool
        // this line is the guard. Either way a revert undoes the whole move.
        FamiliarLimits.enforce(violation);

        lastMoveAt = uint64(block.timestamp);
        (uint256 swapValue, uint256 vaultValue) = _inToken1(swapX64, vaultX64);
        emit Rebalanced(fromLower, fromUpper, m.tickLower, m.tickUpper, swapValue, vaultValue, mover);
    }

    /// @dev Checks every move shares before the limits: a range the pool accepts and a price inside the window.
    function _precheck(MoveRequest calldata m) private view {
        _validateRange(m.tickLower, m.tickUpper);
        uint160 sqrtPriceX96 = _sqrtPriceX96();
        if (sqrtPriceX96 < m.minSqrtPriceX96 || sqrtPriceX96 > m.maxSqrtPriceX96) {
            revert PriceOutsideWindow(sqrtPriceX96, m.minSqrtPriceX96, m.maxSqrtPriceX96);
        }
    }

    /// @dev What the agent's move alone runs into: no range yet (as FamiliarHook judges it), else the tier's limits.
    function _violation(MoveRequest calldata m, uint256 swapValue, uint256 vaultValue)
        private
        view
        returns (bytes memory)
    {
        if (!hasRange) return abi.encodeWithSelector(FamiliarLimits.UnknownRange.selector);
        return FamiliarLimits.check(limit(), _moveFacts(m, swapValue, vaultValue));
    }

    function _moveFacts(MoveRequest calldata m, uint256 swapValue, uint256 vaultValue)
        private
        view
        returns (FamiliarLimits.Move memory)
    {
        return FamiliarLimits.Move({
            fromLower: tickLower,
            fromUpper: tickUpper,
            toLower: m.tickLower,
            toUpper: m.tickUpper,
            swapValue: swapValue,
            vaultValue: vaultValue,
            lastMoveAt: lastMoveAt,
            at: uint64(block.timestamp)
        });
    }

    /// @dev Swap input value and vault value at the current pool price, in token1 times 2^64. Rounded so the share is
    /// never understated (the swap up, the vault down), by less than 2^-64 token1 each. Known limit: a swap sized
    /// exactly at the tier share, to the wei, can read a hair above it and be refused (one wei less passes); the
    /// error never runs the other way.
    function _valuation(SwapIntent calldata swap) private view returns (uint256 swapX64, uint256 vaultX64) {
        uint160 sqrtPriceX96 = _sqrtPriceX96();
        (uint256 amount0, uint256 amount1) = _holdings(sqrtPriceX96);
        vaultX64 = _token0ValueX64(amount0, sqrtPriceX96, false) + amount1 * Q64;
        swapX64 = swap.zeroForOne ? _token0ValueX64(swap.amountIn, sqrtPriceX96, true) : swap.amountIn * Q64;
    }

    /// @dev Value of `amount0` in token1 times 2^64: amount0 * sqrtPrice^2 / 2^128, rounded once below sqrt price 2^128
    /// (where sqrtPrice^2 fits 256 bits) and twice in the same direction above it.
    function _token0ValueX64(uint256 amount0, uint160 sqrtPriceX96, bool roundUp) private pure returns (uint256) {
        uint256 s = sqrtPriceX96;
        (uint256 ratio, uint256 denominator) = s <= type(uint128).max
            ? (s * s, Q64 * Q64)
            : (roundUp ? FullMath.mulDivRoundingUp(s, s, Q64) : FullMath.mulDiv(s, s, Q64), Q64);
        return
            roundUp
                ? FullMath.mulDivRoundingUp(amount0, ratio, denominator)
                : FullMath.mulDiv(amount0, ratio, denominator);
    }

    /// @dev Back to token1 units for events and previews, rounded the same way as the check.
    function _inToken1(uint256 swapX64, uint256 vaultX64) private pure returns (uint256 swapValue, uint256 vaultValue) {
        swapValue = swapX64 / Q64 + (swapX64 % Q64 == 0 ? 0 : 1);
        vaultValue = vaultX64 / Q64;
    }

    function _holdings(uint160 sqrtPriceX96) private view returns (uint256 amount0, uint256 amount1) {
        (amount0, amount1) = _positionAmounts(sqrtPriceX96);
        amount0 += IERC20(token0()).balanceOf(address(this));
        amount1 += IERC20(token1()).balanceOf(address(this));
    }

    function _onlyOwner() private view {
        if (msg.sender != owner) revert NotOwner();
    }

    function _onlyScorer() private view {
        if (msg.sender != scorer) revert NotScorer();
    }

    function _setCeiling(uint8 newCeiling, TierSource source) private {
        if (newCeiling > FamiliarLimits.MAX_TIER) revert FamiliarLimits.InvalidTier(newCeiling);
        uint8 old = tierCeiling;
        emit TierCeilingChanged(old, newCeiling);
        tierCeiling = newCeiling;
        // Only a lowered ceiling pulls the tier down; raising or re-saving it keeps a tier the owner set above it.
        if (newCeiling < old && tier > newCeiling) _setTier(newCeiling, source);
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
