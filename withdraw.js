// Sends all profit held by the contract to your wallet. Usage: npm run withdraw
require('dotenv').config({ path: process.env.ENV_FILE || '.env', quiet: true });
const fs = require('fs');
const { ethers } = require('ethers');

async function main() {
  const cfg = JSON.parse(fs.readFileSync(process.env.CONFIG || 'config.json', 'utf8'));
  const provider = new ethers.JsonRpcProvider(process.env.RPC_URL);
  const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
  const bot = new ethers.Contract(process.env.CONTRACT_ADDRESS, ['function withdraw(address)'], wallet);
  const erc20 = ['function balanceOf(address) view returns (uint256)'];
  for (const t of [...cfg.baseTokens, ...cfg.tradeTokens]) {
    const bal = await new ethers.Contract(t.address, erc20, provider).balanceOf(process.env.CONTRACT_ADDRESS);
    if (bal > 0n) {
      console.log(`Withdrawing ${ethers.formatUnits(bal, t.decimals)} ${t.symbol}…`);
      await (await bot.withdraw(t.address)).wait();
    }
  }
  console.log('Done.');
}
main().catch((e) => { console.error(e.shortMessage || e.message); process.exit(1); });
