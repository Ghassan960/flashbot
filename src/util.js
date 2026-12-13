const { ethers } = require('ethers');

const I = (sigs) => new ethers.Interface(sigs);

const ABI = {
  multicall: I(['function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)']),
  erc20: I(['function balanceOf(address) view returns (uint256)', 'function symbol() view returns (string)']),
  v2Factory: I(['function getPair(address,address) view returns (address)']),
  v2Pair: I(['function getReserves() view returns (uint112,uint112,uint32)', 'function token0() view returns (address)']),
  camelotPair: I([
    'function getReserves() view returns (uint112,uint112,uint16,uint16)',
    'function token0() view returns (address)',
    'function stableSwap() view returns (bool)',
  ]),
  v3Factory: I(['function getPool(address,address,uint24) view returns (address)']),
  v3Pool: I([
    'function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)',
    'function token0() view returns (address)',
  ]),
  addressesProvider: I([
    'function getPool() view returns (address)',
    'function getPoolDataProvider() view returns (address)',
    'function getPriceOracle() view returns (address)',
  ]),
  aavePool: I([
    'function getUserAccountData(address) view returns (uint256 totalCollateralBase,uint256 totalDebtBase,uint256 availableBorrowsBase,uint256 currentLiquidationThreshold,uint256 ltv,uint256 healthFactor)',
    'function getReservesList() view returns (address[])',
    'event Borrow(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint8 interestRateMode, uint256 borrowRate, uint16 indexed referralCode)',
    'event LiquidationCall(address indexed collateralAsset, address indexed debtAsset, address indexed user, uint256 debtToCover, uint256 liquidatedCollateralAmount, address liquidator, bool receiveAToken)',
  ]),
  dataProvider: I([
    'function getUserReserveData(address asset,address user) view returns (uint256 currentATokenBalance,uint256 currentStableDebt,uint256 currentVariableDebt,uint256 principalStableDebt,uint256 scaledVariableDebt,uint256 stableBorrowRate,uint256 liquidityRate,uint40 stableRateLastUpdated,bool usageAsCollateralEnabled)',
    'function getReserveConfigurationData(address asset) view returns (uint256 decimals,uint256 ltv,uint256 liquidationThreshold,uint256 liquidationBonus,uint256 reserveFactor,bool usageAsCollateralEnabled,bool borrowingEnabled,bool stableBorrowRateEnabled,bool isActive,bool isFrozen)',
  ]),
  oracle: I(['function getAssetPrice(address) view returns (uint256)']),
  flashBot: I([
    'function owner() view returns (address)',
    'function executeArb(address asset,uint256 amount,(uint8 kind,address router,address tokenOut,uint24 fee)[] hops,uint256 minProfit) returns (uint256)',
    'function executeLiquidation(address collateral,address debt,address user,uint256 debtToCover,(uint8 kind,address router,address tokenOut,uint24 fee)[] hops,uint256 minProfit) returns (uint256)',
    'function withdraw(address token)',
    'function sweep(address token,uint256 amountIn,(uint8 kind,address router,address tokenOut,uint24 fee)[] hops,uint256 minOut,address to) returns (uint256)',
    'function fundGas(address token,uint256 amountIn,(uint8 kind,address router,address tokenOut,uint24 fee)[] hops,uint256 minEth) returns (uint256)',
    'event Swept(address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut, address to)',
    'event GasFunded(address indexed tokenIn, uint256 amountIn, uint256 ethOut)',
    'event Arbitrage(address indexed asset, uint256 amount, uint256 profit)',
    'event Liquidation(address indexed user, address collateral, address debt, uint256 debtCovered, uint256 profit)',
  ]),
};

// Batch many read calls into one RPC request via Multicall3.
// calls: [{ target, iface, fn, args }]  ->  decoded results (null on failure)
async function multicall(mc, calls, chunk = 400) {
  const out = [];
  for (let i = 0; i < calls.length; i += chunk) {
    const part = calls.slice(i, i + chunk);
    const res = await mc.aggregate3.staticCall(
      part.map((c) => ({ target: c.target, allowFailure: true, callData: c.iface.encodeFunctionData(c.fn, c.args || []) }))
    );
    res.forEach((r, j) => {
      if (!r.success || r.returnData === '0x') return out.push(null);
      try {
        out.push(part[j].iface.decodeFunctionResult(part[j].fn, r.returnData));
      } catch {
        out.push(null);
      }
    });
  }
  return out;
}

const lc = (a) => a.toLowerCase();
const fmt = (n, d = 2) => (n === null || n === undefined || Number.isNaN(n) ? '-' : Number(n).toFixed(d));
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

module.exports = { ethers, ABI, multicall, lc, fmt, short };
