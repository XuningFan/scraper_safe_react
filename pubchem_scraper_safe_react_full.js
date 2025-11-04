/**
 * pubchem_scraper_safe_react_full_v3_2.js
 *
 * 目标：
 *  - 确保 React/SPA 文档页完全渲染后再落盘
 *  - 保存三件套：HTML + PNG + 可见纯文本快照（.txt）
 *  - robots.txt 采用 Allow/Disallow 最长匹配
 *  - 支持 --max-pages / --outdir
 *
 * 用法：
 *   node pubchem_scraper_safe_react_full_v3_2.js --max-pages 20 --outdir ~/Desktop/pubchem_full
 */

const { chromium } = require('playwright');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { URL } = require('url');

// --------------------- CLI ---------------------
const args = process.argv.slice(2);
function arg(flag, def) { const i = args.indexOf(flag); return i !== -1 && i + 1 < args.length ? args[i+1] : def; }
const MAX_PAGES  = parseInt(arg('--max-pages', '15'), 10);
const OUTPUT_DIR = path.resolve(arg('--outdir', '/Users/mac/Documents/agent/scratch_from_db/result'));
if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });
console.log(`📂 输出目录: ${OUTPUT_DIR}`);
console.log(`📄 最大抓取页面数: ${MAX_PAGES}`);

// ------------------ Config ---------------------
const STORAGE_FILE   = path.join(OUTPUT_DIR, 'playwright_storage.json');
const PAGE_LOG       = path.join(OUTPUT_DIR, 'scrape.log');
const TARGET_BASE    = 'https://pubchem.ncbi.nlm.nih.gov';
const START_PATH     = '/docs';
const HEADLESS       = false;
const RESPECT_ROBOTS = true;
const NAV_TIMEOUT    = 120000;  // 导航超时
const RENDER_TIMEOUT = 90000;   // 渲染稳定等待超时
const MIN_DELAY_MS   = 3000;
const MAX_DELAY_MS   = 6000;
const PROXY          = process.env.HTTP_PROXY || process.env.http_proxy || null;

function rand(min=MIN_DELAY_MS,max=MAX_DELAY_MS){ return Math.floor(Math.random()*(max-min+1))+min; }
function sleep(ms){ return new Promise(r=>setTimeout(r,ms)); }
function log(...a){ const line=`[${new Date().toISOString()}] ${a.join(' ')}`; console.log(line); fs.appendFileSync(PAGE_LOG, line+'\n'); }

// -------------- robots.txt 解析 --------------
async function fetchRobotsTxt(baseUrl){
  return new Promise(resolve=>{
    const robotsUrl = new URL('/robots.txt', baseUrl).toString();
    https.get(robotsUrl, res=>{
      if(res.statusCode!==200) return resolve(null);
      let raw=''; res.on('data',c=>raw+=c.toString());
      res.on('end', ()=>{
        const lines = raw.split(/\r?\n/).map(l=>l.trim());
        const rules = { allow:[], disallow:[] };
        for(const l of lines){
          if(/^Allow:/i.test(l))    rules.allow.push(l.split(':')[1].trim());
          if(/^Disallow:/i.test(l)) rules.disallow.push(l.split(':')[1].trim());
        }
        resolve(rules);
      });
    }).on('error', ()=>resolve(null));
  });
}
function isDisallowed(pathname, robots){
  if(!robots) return false;
  const match = arr => (arr||[]).filter(p=>p && pathname.startsWith(p));
  const longest = arr => arr.reduce((a,b)=>b.length>a.length?b:a,'');
  const allow = longest(match(robots.allow));
  const deny  = longest(match(robots.disallow));
  if(allow || deny) log(`🤖 Robots check ${pathname} → allow=${allow} | disallow=${deny}`);
  return deny.length > allow.length;
}

// ----------------- 完全渲染辅助 -----------------
/** 分段滚动触发懒加载（IntersectionObserver/虚拟列表） */
async function scrollReveal(page){
  await page.evaluate(async ()=>{
    const sleep = ms => new Promise(r=>setTimeout(r,ms));
    const doc   = document.documentElement;
    const total = Math.max(doc.scrollHeight, document.body.scrollHeight);
    const steps = 8;
    for(let i=1;i<=steps;i++){
      const y = Math.floor((total*i)/steps);
      window.scrollTo({ top:y, behavior:'instant' });
      await sleep(300);
    }
    await sleep(300);
    window.scrollTo({ top:0, behavior:'instant' });
  });
}

/** 文本长度稳定性检测：多次采样 innerText 长度保持不变，即认为渲染稳定 */
async function waitForContentStable(page, selector, minLen=600, stableRounds=4, sampleInterval=500, timeout=RENDER_TIMEOUT){
  const start = Date.now();
  let prev = -1, stable = 0;
  while(Date.now()-start < timeout){
    const len = await page.evaluate(sel=>{
      const el = document.querySelector(sel);
      if(!el) return -1;
      const text = (el.innerText || '').replace(/\s+/g,' ').trim();
      return text.length;
    }, selector);

    if(len >= minLen){
      if(len === prev) stable++;
      else stable = 0;
      prev = len;
      if(stable >= stableRounds) return true;
    }
    await page.waitForTimeout(sampleInterval);
  }
  return false;
}

/** 综合流程：等待关键容器 → 滚动触发 → 稳定性检测 → 兜底等标题 */
async function hydrateAndWaitFully(page){
  try { await page.waitForSelector('#root, main, #content', { timeout: 30000 }); } catch {}
  await scrollReveal(page);
  const ok = await waitForContentStable(page, '#root, main, #content', 600, 4, 500, RENDER_TIMEOUT);
  if(!ok){
    await scrollReveal(page);
    try { await page.waitForSelector('h1,h2,.page-title,[data-testid*="title"]', { timeout: 15000 }); } catch {}
  }
}

/** 导航：不等 networkidle，改用 domcontentloaded + 自定义渲染检测 */
async function gotoAndRender(page, url){
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
  await hydrateAndWaitFully(page);
}

// ----------------- 可见纯文本快照 -----------------
/**
 * 从 #root/main/#content 抽取“可见文本”：
 * - 过滤 display:none / visibility:hidden / aria-hidden
 * - 合并多余空白
 * 生成与 HTML/PNG 同名的 .txt，便于与 Markdown 对齐校验
 */
async function extractVisibleText(page){
  return await page.evaluate(() => {
    const container = document.querySelector('#root') || document.querySelector('main') || document.querySelector('#content') || document.body;

    // 深度遍历拼接“可见文本”
    const isHidden = (el) => {
      if (!el) return true;
      const cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || el.getAttribute('aria-hidden') === 'true') return true;
      // 如果元素本身可见，但祖先隐藏，也应该视为不可见
      let parent = el.parentElement;
      while (parent) {
        const cps = window.getComputedStyle(parent);
        if (cps.display === 'none' || cps.visibility === 'hidden' || parent.getAttribute('aria-hidden') === 'true') return true;
        parent = parent.parentElement;
      }
      return false;
    };

    // 仅取可见容器的 innerText；这能保留布局中的换行/列表分段
    // 若想更细控制（逐节点拼接），可改成 TreeWalker。
    const text = (container && !isHidden(container)) ? (container.innerText || '') : '';
    return text.replace(/\s+\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
  });
}

/** 保存 HTML + PNG + TXT */
async function saveSnapshot(page, pageUrl, index, outdir){
  const safe = pageUrl.replace(/[^\w]+/g,'_');
  const htmlFile = path.join(outdir, `page_${index}_${safe}.html`);
  const pngFile  = path.join(outdir, `page_${index}_${safe}.png`);
  const txtFile  = path.join(outdir, `page_${index}_${safe}.txt`);

  const html = await page.evaluate(()=>document.documentElement.outerHTML);
  fs.writeFileSync(htmlFile, html, 'utf8');

  await page.screenshot({ path: pngFile, fullPage: true });

  const visibleText = await extractVisibleText(page);
  fs.writeFileSync(txtFile, visibleText, 'utf8');

  log(`✅ Saved: ${htmlFile} | ${pngFile} | ${txtFile}`);
  return { htmlFile, pngFile, txtFile };
}

// ------------------ 主流程 --------------------
(async()=>{
  let browser;
  try{
    const robots = RESPECT_ROBOTS ? await fetchRobotsTxt(TARGET_BASE) : null;

    const argsLaunch = [];
    if (PROXY) argsLaunch.push(`--proxy-server=${PROXY}`);
    browser = await chromium.launch({ headless: HEADLESS, args: argsLaunch });

    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
      viewport: { width: 1366, height: 900 },
      serviceWorkers: 'block',
      javaScriptEnabled: true,
      ignoreHTTPSErrors: true,
      bypassCSP: true,
      colorScheme: 'dark',
      locale: 'en-US',
      timezoneId: 'America/Los_Angeles',
    });

    if (fs.existsSync(STORAGE_FILE)) {
      const state = JSON.parse(fs.readFileSync(STORAGE_FILE,'utf8'));
      await context.addCookies(state.cookies || []);
    }

    const page    = await context.newPage();
    const visited = new Set();
    const queue   = [new URL(START_PATH, TARGET_BASE).toString()];

    let idx=0;
    while(queue.length && idx<MAX_PAGES){
      const url = queue.shift();
      if(visited.has(url)) continue;
      visited.add(url);

      const pathname = new URL(url).pathname;
      if(RESPECT_ROBOTS && isDisallowed(pathname, robots)){
        log(`🚫 跳过 robots.txt 禁止路径: ${url}`);
        continue;
      }

      try{
        log(`🌐 抓取第 ${idx+1} 页: ${url}`);
        await gotoAndRender(page, url);
        await saveSnapshot(page, url, idx, OUTPUT_DIR);

        // 把更多 /docs/ 链接放入队列
        const links = await page.$$eval('a[href^="/docs/"]', as => as.map(a => new URL(a.href, window.location.origin).href));
        for(const l of links){
          if(l.startsWith(TARGET_BASE) && !visited.has(l)) queue.push(l);
        }

        idx++;
        const delay = rand();
        log(`⏳ 延迟 ${delay}ms 后继续...`);
        await sleep(delay);
      }catch(e){
        log(`❌ 抓取错误: ${url} | ${e.message}`);
        // 失败也尽量落地当前可获得的快照，便于排查
        try { await saveSnapshot(page, url, idx, OUTPUT_DIR); } catch {}
        await sleep(rand(4000,8000));
      }
    }

    const cookies = await context.cookies();
    fs.writeFileSync(STORAGE_FILE, JSON.stringify({ cookies }, null, 2));
    log('💾 会话状态已保存。');

  }catch(e){
    log('💥 Fatal:', e.message);
  }finally{
    try { if (browser) await browser.close(); } catch {}
  }
})();

