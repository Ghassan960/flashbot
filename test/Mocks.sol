// SPDX-License-Identifier: MIT
pragma solidity ^0.8.10;

// Test-only mocks: fake tokens, Uniswap V2 / Camelot / Uniswap V3 style exchanges, Aave, Multicall3.

contract MockERC20 {
    string public symbol;
    uint8 public decimals;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    constructor(string memory s, uint8 d) { symbol = s; decimals = d; }
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { balanceOf[msg.sender] -= a; balanceOf[to] += a; return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        if (allowance[f][msg.sender] != type(uint256).max) allowance[f][msg.sender] -= a;
        balanceOf[f] -= a; balanceOf[to] += a; return true;
    }
}

// ---------- constant-product pool core (fee in 1e5 units: 300 = 0.3%) ----------
abstract contract BasePair {
    event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to);
    address public token0;
    address public token1;
    uint256 internal r0;
    uint256 internal r1;
    uint256 internal f0;
    uint256 internal f1;
    constructor(address a, address b, uint256 fa, uint256 fb) {
        (token0, token1) = a < b ? (a, b) : (b, a);
        f0 = fa; f1 = fb;
    }
    // amounts given for (a, b) in any order
    function addLiquidity(address a, uint256 amtA, uint256 amtB) external {
        (uint256 x0, uint256 x1) = a == token0 ? (amtA, amtB) : (amtB, amtA);
        MockERC20(token0).transferFrom(msg.sender, address(this), x0);
        MockERC20(token1).transferFrom(msg.sender, address(this), x1);
        r0 += x0; r1 += x1;
    }
    function amountOut(address tokenIn, uint256 amtIn) public view returns (uint256) {
        bool z = tokenIn == token0;
        (uint256 rin, uint256 rout, uint256 f) = z ? (r0, r1, f0) : (r1, r0, f1);
        uint256 inF = amtIn * (100000 - f);
        return (inF * rout) / (rin * 100000 + inF);
    }
    // tokens must already be transferred in
    function swapIn(address tokenIn, uint256 amtIn, address to) external returns (uint256 out) {
        out = amountOut(tokenIn, amtIn);
        if (tokenIn == token0) { r0 += amtIn; r1 -= out; MockERC20(token1).transfer(to, out); }
        else { r1 += amtIn; r0 -= out; MockERC20(token0).transfer(to, out); }
        _logSwap(tokenIn == token0, amtIn, out, to);
    }
    function _logSwap(bool zeroIn, uint256 amtIn, uint256 out, address to) internal virtual {
        if (zeroIn) emit Swap(msg.sender, amtIn, 0, 0, out, to);
        else emit Swap(msg.sender, 0, amtIn, out, 0, to);
    }
}

contract MockV2Pair is BasePair {
    constructor(address a, address b) BasePair(a, b, 300, 300) {}
    function getReserves() external view returns (uint112, uint112, uint32) { return (uint112(r0), uint112(r1), 0); }
}

contract MockCamelotPair is BasePair {
    bool public stableSwap = false;
    constructor(address a, address b, uint256 fee0, uint256 fee1) BasePair(a, b, fee0, fee1) {}
    function getReserves() external view returns (uint112, uint112, uint16, uint16) {
        return (uint112(r0), uint112(r1), uint16(f0), uint16(f1));
    }
}

contract MockV3Pool is BasePair {
    event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick);
    uint24 public fee;
    function _logSwap(bool zeroIn, uint256 amtIn, uint256 out, address to) internal override {
        if (zeroIn) emit Swap(msg.sender, to, int256(amtIn), -int256(out), 0, 0, 0);
        else emit Swap(msg.sender, to, -int256(out), int256(amtIn), 0, 0, 0);
    }
    constructor(address a, address b, uint24 _fee) BasePair(a, b, _fee / 10, _fee / 10) { fee = _fee; }
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        uint256 sp = _sqrt((r1 << 128) / r0) << 32; // sqrt(r1/r0) * 2^96
        return (uint160(sp), 0, 0, 0, 0, 0, true);
    }
    function _sqrt(uint256 x) internal pure returns (uint256 y) {
        if (x == 0) return 0;
        uint256 z = (x + 1) / 2; y = x;
        while (z < y) { y = z; z = (x / z + z) / 2; }
    }
}

contract MockV2Factory {
    mapping(address => mapping(address => address)) public getPair;
    function setPair(address a, address b, address p) external { getPair[a][b] = p; getPair[b][a] = p; }
}

contract MockV3Factory {
    mapping(address => mapping(address => mapping(uint24 => address))) public getPool;
    function setPool(address a, address b, uint24 fee, address p) external { getPool[a][b][fee] = p; getPool[b][a][fee] = p; }
}

contract MockV2Router {
    MockV2Factory public factory;
    constructor(MockV2Factory f) { factory = f; }
    function swapExactTokensForTokens(uint256 amtIn, uint256 minOut, address[] calldata path, address to, uint256)
        external returns (uint256[] memory a)
    {
        address p = factory.getPair(path[0], path[1]);
        require(p != address(0), "no pair");
        MockERC20(path[0]).transferFrom(msg.sender, p, amtIn);
        uint256 out = BasePair(p).swapIn(path[0], amtIn, to);
        require(out >= minOut, "INSUFFICIENT_OUTPUT_AMOUNT");
        a = new uint256[](2); a[0] = amtIn; a[1] = out;
    }
}

contract MockCamelotRouter {
    MockV2Factory public factory;
    constructor(MockV2Factory f) { factory = f; }
    function swapExactTokensForTokensSupportingFeeOnTransferTokens(
        uint256 amtIn, uint256 minOut, address[] calldata path, address to, address, uint256
    ) external {
        address p = factory.getPair(path[0], path[1]);
        require(p != address(0), "no pair");
        MockERC20(path[0]).transferFrom(msg.sender, p, amtIn);
        require(BasePair(p).swapIn(path[0], amtIn, to) >= minOut, "INSUFFICIENT_OUTPUT_AMOUNT");
    }
}

contract MockV3Router {
    struct ExactInputSingleParams {
        address tokenIn; address tokenOut; uint24 fee; address recipient;
        uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96;
    }
    MockV3Factory public factory;
    constructor(MockV3Factory f) { factory = f; }
    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 out) {
        address pool = factory.getPool(p.tokenIn, p.tokenOut, p.fee);
        require(pool != address(0), "no pool");
        MockERC20(p.tokenIn).transferFrom(msg.sender, pool, p.amountIn);
        out = BasePair(pool).swapIn(p.tokenIn, p.amountIn, p.recipient);
        require(out >= p.amountOutMinimum, "Too little received");
    }
}

interface IFlashReceiver {
    function executeOperation(address, uint256, uint256, address, bytes calldata) external returns (bool);
}

// Aave pool + addresses provider + data provider + oracle in one mock
contract MockAave {
    event LiquidationCall(address indexed collateralAsset, address indexed debtAsset, address indexed user, uint256 debtToCover, uint256 liquidatedCollateralAmount, address liquidator, bool receiveAToken);
    event Borrow(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint8 interestRateMode, uint256 borrowRate, uint16 indexed referralCode);

    struct Pos { address coll; address debt; uint256 collAmt; uint256 debtAmt; uint256 hf; }
    mapping(address => Pos) public pos;
    address[] internal reserves;
    mapping(address => uint256) public price; // USD, 8 decimals
    mapping(address => uint8) public dec;

    function getPool() external view returns (address) { return address(this); }
    function getPoolDataProvider() external view returns (address) { return address(this); }
    function getPriceOracle() external view returns (address) { return address(this); }
    function FLASHLOAN_PREMIUM_TOTAL() external pure returns (uint128) { return 5; }

    function addReserve(address a, uint256 px, uint8 d) external { reserves.push(a); price[a] = px; dec[a] = d; }
    function setPrice(address a, uint256 px) external { price[a] = px; }
    function getReservesList() external view returns (address[] memory) { return reserves; }
    function getAssetPrice(address a) external view returns (uint256) { return price[a]; }

    function setPosition(address user, address coll, address debt, uint256 collAmt, uint256 debtAmt, uint256 hf) external {
        pos[user] = Pos(coll, debt, collAmt, debtAmt, hf);
        emit Borrow(debt, user, user, debtAmt, 2, 0, 0);
    }
    function setHealth(address user, uint256 hf) external { pos[user].hf = hf; }

    function _usd(address a, uint256 amt) internal view returns (uint256) { return (amt * price[a]) / (10 ** dec[a]); }

    function getUserAccountData(address u) external view returns (uint256, uint256, uint256, uint256, uint256, uint256) {
        Pos memory p = pos[u];
        if (p.debtAmt == 0) return (_usd(p.coll, p.collAmt), 0, 0, 0, 0, type(uint256).max);
        return (_usd(p.coll, p.collAmt), _usd(p.debt, p.debtAmt), 0, 8000, 7500, p.hf);
    }

    function getUserReserveData(address asset, address u)
        external view returns (uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint40, bool)
    {
        Pos memory p = pos[u];
        uint256 c = asset == p.coll ? p.collAmt : 0;
        uint256 d = asset == p.debt ? p.debtAmt : 0;
        return (c, 0, d, 0, d, 0, 0, 0, c > 0);
    }

    function getReserveConfigurationData(address a)
        external view returns (uint256, uint256, uint256, uint256, uint256, bool, bool, bool, bool, bool)
    {
        return (dec[a], 7500, 8000, 10500, 1000, true, true, false, true, false);
    }

    function liquidationCall(address coll, address debt, address user, uint256 cover, bool) external {
        Pos storage p = pos[user];
        require(p.hf < 1e18, "HEALTH_FACTOR_NOT_BELOW_THRESHOLD");
        require(p.coll == coll && p.debt == debt, "bad assets");
        uint256 maxCover = p.hf < 95e16 ? p.debtAmt : p.debtAmt / 2;
        uint256 actual = cover > maxCover ? maxCover : cover;
        MockERC20(debt).transferFrom(msg.sender, address(this), actual);
        // collateral = debt value * 1.05 bonus
        uint256 out = (actual * price[debt] * (10 ** dec[coll]) * 10500) / (price[coll] * (10 ** dec[debt]) * 10000);
        if (out > p.collAmt) out = p.collAmt;
        p.collAmt -= out;
        p.debtAmt -= actual;
        p.hf = p.debtAmt == 0 ? type(uint256).max : 12e17;
        MockERC20(coll).transfer(msg.sender, out);
        emit LiquidationCall(coll, debt, user, actual, out, msg.sender, false);
    }

    function flashLoanSimple(address receiver, address asset, uint256 amount, bytes calldata params, uint16) external {
        uint256 premium = (amount * 5) / 10000;
        MockERC20(asset).transfer(receiver, amount);
        require(IFlashReceiver(receiver).executeOperation(asset, amount, premium, msg.sender, params), "op failed");
        MockERC20(asset).transferFrom(receiver, address(this), amount + premium);
    }
}

contract Multicall3 {
    struct Call3 { address target; bool allowFailure; bytes callData; }
    struct Result { bool success; bytes returnData; }
    function aggregate3(Call3[] calldata calls) external payable returns (Result[] memory r) {
        r = new Result[](calls.length);
        for (uint256 i = 0; i < calls.length; i++) {
            (bool ok, bytes memory d) = calls[i].target.call(calls[i].callData);
            require(ok || calls[i].allowFailure, "call failed");
            r[i] = Result(ok, d);
        }
    }
}

contract MockWETH is MockERC20 {
    constructor() MockERC20("WETH", 18) {}
    function deposit() public payable { balanceOf[msg.sender] += msg.value; }
    function withdraw(uint256 a) external { balanceOf[msg.sender] -= a; payable(msg.sender).transfer(a); }
    receive() external payable { deposit(); }
}

// A rival arbitrage bot: buys on a V3-style pool and sells on a V2-style pool in ONE transaction.
contract MockCompetitor {
    function arb(address tokenA, uint256 amt, address v3Router, uint24 fee, address tokenB, address v2Router) external {
        MockERC20(tokenA).approve(v3Router, type(uint256).max);
        MockERC20(tokenB).approve(v2Router, type(uint256).max);
        uint256 gotB = MockV3Router(v3Router).exactInputSingle(MockV3Router.ExactInputSingleParams(tokenA, tokenB, fee, address(this), amt, 0, 0));
        address[] memory path = new address[](2);
        path[0] = tokenB; path[1] = tokenA;
        MockV2Router(v2Router).swapExactTokensForTokens(gotB, 0, path, address(this), block.timestamp);
    }
}
