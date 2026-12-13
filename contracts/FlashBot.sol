// SPDX-License-Identifier: MIT
pragma solidity ^0.8.10;

/*
  FlashBot v3 — Aave V3 flash loans for
    (1) multi-hop arbitrage across Uniswap V2-style, Camelot V2 and Uniswap V3 exchanges
    (2) Aave liquidations (repay a risky loan, receive collateral + bonus, swap back, repay flash loan)

    (3) autopilot helpers: sweep() converts profit to one token and pays it out,
        fundGas() turns profit into ETH for the bot wallet's gas

  Every action is atomic: if the final balance is not >= loan + fee + minProfit,
  the whole transaction reverts and you only pay gas.
  Only the owner (the deploying wallet) can trigger actions or withdraw.
*/

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
}

interface IPoolAddressesProvider {
    function getPool() external view returns (address);
}

interface IPool {
    function flashLoanSimple(address receiver, address asset, uint256 amount, bytes calldata params, uint16 referral) external;
    function liquidationCall(address collateralAsset, address debtAsset, address user, uint256 debtToCover, bool receiveAToken) external;
}

interface IWETH {
    function withdraw(uint256) external;
}

interface IV2Router {
    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external returns (uint256[] memory);
}

interface ICamelotRouter {
    function swapExactTokensForTokensSupportingFeeOnTransferTokens(
        uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, address referrer, uint256 deadline
    ) external;
}

interface IV3Router {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }
    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256);
}

contract FlashBot {
    // kind: 0 = Uniswap V2-style router, 1 = Camelot V2 router, 2 = Uniswap V3 SwapRouter02
    struct Hop {
        uint8 kind;
        address router;
        address tokenOut;
        uint24 fee; // only for V3 (e.g. 500 = 0.05%)
    }

    uint8 private constant ACTION_ARB = 1;
    uint8 private constant ACTION_LIQ = 2;

    address public immutable owner;
    IPool public immutable POOL;
    address public immutable WETH;
    uint256 private _startBalance; // asset balance before the flash loan (protects stored profit)

    event Arbitrage(address indexed asset, uint256 amount, uint256 profit);
    event Liquidation(address indexed user, address collateral, address debt, uint256 debtCovered, uint256 profit);
    event Swept(address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut, address to);
    event GasFunded(address indexed tokenIn, uint256 amountIn, uint256 ethOut);

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    constructor(address addressesProvider, address weth) {
        owner = msg.sender;
        POOL = IPool(IPoolAddressesProvider(addressesProvider).getPool());
        WETH = weth;
    }

    receive() external payable {} // needed to unwrap WETH

    // ---------------- Arbitrage ----------------
    // Borrow `amount` of `asset`, run hops (last hop must return to `asset`), keep profit.
    function executeArb(address asset, uint256 amount, Hop[] calldata hops, uint256 minProfit)
        external onlyOwner returns (uint256 profit)
    {
        require(hops.length >= 2 && hops[hops.length - 1].tokenOut == asset, "bad route");
        _startBalance = IERC20(asset).balanceOf(address(this));
        POOL.flashLoanSimple(address(this), asset, amount, abi.encode(ACTION_ARB, abi.encode(hops, minProfit)), 0);
        profit = IERC20(asset).balanceOf(address(this)) - _startBalance;
        emit Arbitrage(asset, amount, profit);
    }

    // ---------------- Liquidation ----------------
    // Borrow `debtToCover` of `debt`, liquidate `user`, swap seized collateral back to `debt` via hops.
    function executeLiquidation(
        address collateral,
        address debt,
        address user,
        uint256 debtToCover,
        Hop[] calldata hops,
        uint256 minProfit
    ) external onlyOwner returns (uint256 profit) {
        if (hops.length > 0) require(hops[hops.length - 1].tokenOut == debt, "bad route");
        else require(collateral == debt, "need swap route");
        _startBalance = IERC20(debt).balanceOf(address(this));
        POOL.flashLoanSimple(
            address(this), debt, debtToCover, abi.encode(ACTION_LIQ, abi.encode(collateral, user, hops, minProfit)), 0
        );
        profit = IERC20(debt).balanceOf(address(this)) - _startBalance;
        emit Liquidation(user, collateral, debt, debtToCover, profit);
    }

    // ---------------- Aave callback ----------------
    function executeOperation(address asset, uint256 amount, uint256 premium, address initiator, bytes calldata params)
        external returns (bool)
    {
        require(msg.sender == address(POOL), "caller not pool");
        require(initiator == address(this), "bad initiator");

        (uint8 action, bytes memory data) = abi.decode(params, (uint8, bytes));
        uint256 minProfit = action == ACTION_ARB ? _doArb(asset, amount, data) : _doLiquidation(asset, amount, data);

        uint256 owed = amount + premium;
        require(IERC20(asset).balanceOf(address(this)) >= _startBalance + owed + minProfit, "not profitable");
        _approveIfNeeded(asset, address(POOL), owed);
        return true;
    }

    function _doArb(address asset, uint256 amount, bytes memory data) internal returns (uint256 minProfit) {
        Hop[] memory hops;
        (hops, minProfit) = abi.decode(data, (Hop[], uint256));
        _runHops(asset, amount, hops);
    }

    function _doLiquidation(address debt, uint256 amount, bytes memory data) internal returns (uint256 minProfit) {
        (address collateral, address user, Hop[] memory hops, uint256 mp) = abi.decode(data, (address, address, Hop[], uint256));
        minProfit = mp;
        _approveIfNeeded(debt, address(POOL), amount);
        uint256 collBefore = IERC20(collateral).balanceOf(address(this));
        POOL.liquidationCall(collateral, debt, user, amount, false);
        if (hops.length > 0) {
            uint256 seized = IERC20(collateral).balanceOf(address(this)) - collBefore;
            _runHops(collateral, seized, hops);
        }
    }

    // ---------------- Swaps ----------------
    function _runHops(address tokenIn, uint256 amountIn, Hop[] memory hops) internal returns (uint256) {
        for (uint256 i = 0; i < hops.length; i++) {
            amountIn = _swap(hops[i], tokenIn, amountIn);
            tokenIn = hops[i].tokenOut;
        }
        return amountIn;
    }

    function _swap(Hop memory h, address tokenIn, uint256 amountIn) internal returns (uint256 out) {
        _approveIfNeeded(tokenIn, h.router, amountIn);
        uint256 before = IERC20(h.tokenOut).balanceOf(address(this));
        if (h.kind == 2) {
            IV3Router(h.router).exactInputSingle(
                IV3Router.ExactInputSingleParams(tokenIn, h.tokenOut, h.fee, address(this), amountIn, 0, 0)
            );
        } else {
            address[] memory path = new address[](2);
            path[0] = tokenIn;
            path[1] = h.tokenOut;
            if (h.kind == 1) {
                ICamelotRouter(h.router).swapExactTokensForTokensSupportingFeeOnTransferTokens(
                    amountIn, 0, path, address(this), address(0), block.timestamp
                );
            } else {
                IV2Router(h.router).swapExactTokensForTokens(amountIn, 0, path, address(this), block.timestamp);
            }
        }
        out = IERC20(h.tokenOut).balanceOf(address(this)) - before;
        // Per-hop slippage is not checked: the final profit check in executeOperation protects the whole trade.
    }

    // Approve once to max (saves gas on later trades). Handles tokens that need approve(0) first.
    function _approveIfNeeded(address token, address spender, uint256 amount) internal {
        if (IERC20(token).allowance(address(this), spender) >= amount) return;
        if (IERC20(token).allowance(address(this), spender) > 0) _call(token, abi.encodeWithSelector(0x095ea7b3, spender, 0));
        _call(token, abi.encodeWithSelector(0x095ea7b3, spender, type(uint256).max));
    }

    function _call(address token, bytes memory data) internal {
        (bool ok, bytes memory ret) = token.call(data);
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "token call failed");
    }

    // ---------------- Autopilot ----------------
    // Convert `amountIn` of `token` (0 = whole balance) to the last hop's token and send it to `to`.
    // With no hops, sends `token` itself. Reverts if the result is below minOut.
    function sweep(address token, uint256 amountIn, Hop[] calldata hops, uint256 minOut, address to)
        external onlyOwner returns (uint256 out)
    {
        require(to != address(0), "no payout address");
        if (amountIn == 0) amountIn = IERC20(token).balanceOf(address(this));
        require(amountIn > 0, "nothing to sweep");
        address tokenOut = hops.length == 0 ? token : hops[hops.length - 1].tokenOut;
        out = hops.length == 0 ? amountIn : _runHops(token, amountIn, hops);
        require(out >= minOut, "slippage");
        _call(tokenOut, abi.encodeWithSelector(0xa9059cbb, to, out));
        emit Swept(token, tokenOut, amountIn, out, to);
    }

    // Turn profit into native ETH for the owner wallet's gas. Route must end in WETH (or token == WETH).
    function fundGas(address token, uint256 amountIn, Hop[] calldata hops, uint256 minEth)
        external onlyOwner returns (uint256 ethOut)
    {
        if (token == WETH) {
            require(hops.length == 0, "no hops for WETH");
            ethOut = amountIn;
        } else {
            require(hops.length > 0 && hops[hops.length - 1].tokenOut == WETH, "route must end in WETH");
            ethOut = _runHops(token, amountIn, hops);
        }
        require(ethOut >= minEth, "slippage");
        IWETH(WETH).withdraw(ethOut);
        (bool ok, ) = owner.call{value: ethOut}("");
        require(ok, "eth send failed");
        emit GasFunded(token, amountIn, ethOut);
    }

    // ---------------- Owner ----------------
    function withdraw(address token) external onlyOwner {
        uint256 bal = IERC20(token).balanceOf(address(this));
        _call(token, abi.encodeWithSelector(0xa9059cbb, owner, bal));
    }
}
