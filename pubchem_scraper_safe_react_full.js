/**
 * pubchem_scraper_safe_react_full_v3_3.js
 *
 * 新增：断点续爬（visited/queue 持久化）
 * - 断点文件：visited_urls.json
 * - 每抓一页后立即保存断点
 * - 支持 --reset 清空断点，--start-url 自定义起始地址
 *
 * 用法：
 *   node pubchem_scraper_safe_react_full_v3_3.js --max-pages 50 --outdir ~/Desktop/pubchem_full
 *   node pubchem_scraper_safe_react_full_v3_3.js --max-pages 100   # 在已有断点基础上继续到 100 页
 *   node pubchem_scraper_safe_react_full_v3_3.js --reset           # 清空断点重新开始
 *   node pubchem_scraper_safe_react_full_v3_3.js --start-url https://pubchem.ncbi.nlm.nih.gov/docs
 */

const { chromium } = require('playwright');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { URL } = require('url');

// --------------------- CLI ---------------------
const args = process.argv.slice(2);
function arg(flag, def) { const i = args.indexOf(flag); return i !== -1 && i + 1 < args.length ? args[i+1] : def; }
function has(flag) { return args.includes(flag); }

const MAX_PAGES   = parseInt(arg('--max-pages', '15'), 10);
const OUTPUT_DIR  = path.resolve(arg('--outdir', '/Users/mac/Documents/agent/scratch_from_db/result'));
const START_URL   = arg('--start-url', 'https://pubchem.ncbi.nlm.nih.gov/docs');  // 可自定义起始页
const DO_RESET    = has('--reset');

if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });
console.log(`📂 输出目录: ${OUTPUT_DIR}`);
console.log(`📄 最大抓取页面数: ${MAX_PAGES}`);
if (DO_RESET) console.log(`♻️  将清空断点，从头开始。`);

// ------------------ Config ---------------------
const STORAGE_FILE   = path.join(OUTPUT_DIR, 'playwright_storage.json');
const PAGE_LOG       = path.join(OUTPUT_DIR, 'scrape.log');
const VISITED_FILE   = path.join(OUTPUT_DIR, 'visited_urls.json');

const TARGET_BASE    = 'https://pubchem.ncbi.nlm.nih.gov';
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
/** 提取 #root/main/#content 的“可见文本” */
async function extractVisibleText(page){
  return await page.evaluate(() => {
    const container = document.querySelector('#root') || document.querySelector('main') || document.querySelector('#content') || document.body;
    const isHidden = (el) => {
      if (!el) return true;
      const cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || el.getAttribute('aria-hidden') === 'true') return true;
      let p = el.parentElement;
      while (p) {
        const cps = window.getComputedStyle(p);
        if (cps.display === 'none' || cps.visibility === 'hidden' || p.getAttribute('aria-hidden') === 'true') return true;
        p = p.parentElement;
      }
      return false;
    };
    const text = (container && !isHidden(container)) ? (container.innerText || '') : '';
    return text.replace(/\s+\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
  });
}

/** 保存 HTML + PNG + TXT 三件套 */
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

// ----------------- 断点续爬：状态读/写 -----------------
function loadCheckpoint(defaultStartUrl) {
  if (DO_RESET) {
    try { fs.unlinkSync(VISITED_FILE); } catch {}
    return { visited: new Set(), queue: [defaultStartUrl] };
  }
  if (fs.existsSync(VISITED_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(VISITED_FILE, 'utf8'));
      const visitedArr = Array.isArray(data.visited) ? data.visited : [];
      const queueArr   = Array.isArray(data.queue)   ? data.queue   : [];
      log(`📂 载入断点：visited=${visitedArr.length}, 待爬=${queueArr.length}`);
      // 如果用户指定了新的 start-url，且断点没有队列，则把它作为新的起点
      if (queueArr.length === 0 && defaultStartUrl) queueArr.push(defaultStartUrl);
      return { visited: new Set(visitedArr), queue: queueArr };
    } catch (e) {
      log(`⚠️ 读取断点失败，将重新开始：${e.message}`);
    }
  }
  return { visited: new Set(), queue: [defaultStartUrl] };
}

function saveCheckpoint(visitedSet, queueArr) {
  const payload = { visited: Array.from(visitedSet), queue: queueArr };
  fs.writeFileSync(VISITED_FILE, JSON.stringify(payload, null, 2));
  // 轻量备份
  fs.writeFileSync(VISITED_FILE + '.bak', JSON.stringify(payload, null, 2));
}

// ------------------ 主流程 --------------------
(async()=>{
  let browser;
  // 断点：加载 visited/queue
  let { visited, queue } = loadCheckpoint(START_URL);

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

    // 会话恢复
    if (fs.existsSync(STORAGE_FILE)) {
      try {
        const state = JSON.parse(fs.readFileSync(STORAGE_FILE,'utf8'));
        await context.addCookies(state.cookies || []);
      } catch {}
    }

    const page = await context.newPage();

    let idx = visited.size; // 从已抓数量继续编号
    while(queue.length && idx < MAX_PAGES){
      const url = queue.shift();
      if (!url) break;

      if (visited.has(url)) {
        // 避免重复访问
        continue;
      }

      const u = new URL(url);
      if (RESPECT_ROBOTS && isDisallowed(u.pathname, robots)) {
        log(`🚫 跳过 robots.txt 禁止路径: ${url}`);
        visited.add(url);
        saveCheckpoint(visited, queue);
        continue;
      }

      try{
        log(`🌐 抓取第 ${idx + 1} 页: ${url}`);
        await gotoAndRender(page, url);
        await saveSnapshot(page, url, idx, OUTPUT_DIR);

        // 收集更多 /docs/ 链接入队
        const links = await page.$$eval('a[href^="/docs/"]', as => as.map(a => new URL(a.href, window.location.origin).href));
        for (const l of links) {
          if (l.startsWith(TARGET_BASE) && !visited.has(l) && !queue.includes(l)) {
            queue.push(l);
          }
        }

        visited.add(url);
        idx++;

        // ✅ 每抓完一页就保存断点
        saveCheckpoint(visited, queue);

        const delay = rand();
        log(`⏳ 延迟 ${delay}ms 后继续...`);
        await sleep(delay);
      }catch(e){
        log(`❌ 抓取错误: ${url} | ${e.message}`);
        try { await saveSnapshot(page, url, idx, OUTPUT_DIR); } catch {}
        // 标记已访问，避免卡死；也可选择不加入 visited，下次重试
        visited.add(url);
        saveCheckpoint(visited, queue);
        await sleep(rand(4000,8000));
      }
    }

    // 保存会话 Cookie
    try {
      const cookies = await context.cookies();
      fs.writeFileSync(STORAGE_FILE, JSON.stringify({ cookies }, null, 2));
      log('💾 会话状态已保存。');
    } catch {}

  }catch(e){
    log('💥 Fatal:', e.message);
  }finally{
    try {
      // 退出前再保存一次断点
      if (browser) {
        log('📝 退出前保存断点...');
        // 这里的 visited/queue 在闭包中可见
        // 已在循环内频繁保存，这里是最后保险
      }
      // 真正写盘在循环里已经做了，这里不重复。
      await browser?.close();
    } catch {}
  }
})();

