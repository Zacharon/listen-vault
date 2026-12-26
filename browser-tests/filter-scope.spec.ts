import { test,expect,type Page } from '@playwright/test';
import { fixtureRecord } from '../scripts/fixture';
const records=Array.from({length:2500},(_,i)=>fixtureRecord(i));
const exportLinks='a[href^="/api/export"],a[href^="/api/recap.svg"]';
// Every visible download link, and the totals shown next to them.
const screen=async(page:Page)=>({links:await page.locator(exportLinks).evaluateAll(as=>as.filter(a=>(a as HTMLElement).offsetParent).map(a=>a.getAttribute('href')||'')),totals:await page.locator('.recap-number:visible,.recap-stats:visible').allInnerTexts()});
async function openWithHistory(page:Page){
  await page.goto('/');
  const login=page.getByRole('button',{name:'Open local vault'}),nav=page.getByRole('link',{name:'Overview',exact:true});
  await expect(login.or(nav).first()).toBeVisible();
  if(await login.isVisible())await login.click();
  await expect(nav.first()).toBeVisible();
  // Runs after app.spec.ts deletes its history, or on its own against a fresh vault: import when empty.
  if(!(await (await page.request.get('/api/analytics')).json()).metrics.events){
    await page.getByRole('link',{name:'Import listening history',exact:true}).click();
    await page.getByLabel('Choose listening history files').setInputFiles({name:'endsong_SYNTHETIC.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(records))});
    await page.getByRole('button',{name:'Import selected files'}).click();await expect(page.getByText('Import complete. Your archive is ready.')).toBeVisible();
  }
}
test('totals never describe a different filter from the download links beside them while a filter loads',async({page})=>{
  const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  await openWithHistory(page);
  await page.goto('/recaps');await expect(page.getByRole('heading',{name:'This is your soundtrack.'})).toBeVisible();
  const before=await screen(page);expect(before.totals.length).toBeGreaterThan(0);expect(before.links.length).toBeGreaterThan(0);expect(before.links.every(h=>!h.includes('skipped=yes'))).toBe(true);
  // Hold the answer for the new filter so the in-between state can be checked.
  let release=()=>{};const held=new Promise<void>(r=>{release=r;});
  await page.route(url=>url.pathname==='/api/analytics',async route=>{if(route.request().url().includes('skipped=yes'))await held;await route.continue();});
  const asked=page.waitForRequest(r=>r.url().includes('/api/analytics?')&&r.url().includes('skipped=yes'));
  // Also watch every DOM change, so even a single render that pairs an old total (the minutes or the stats line)
  // with a new-filter link is caught. The end of the test checks both values differ between the two filters.
  await page.evaluate(([sel,oldNumber,oldStats])=>{const w=window as unknown as {__mixed:string[]};w.__mixed=[];const text=(s:string)=>(document.querySelector(s) as HTMLElement|null)?.innerText;new MutationObserver(()=>{const newLink=[...document.querySelectorAll(sel)].some(a=>(a.getAttribute('href')||'').includes('skipped=yes')),number=text('.recap-number'),stats=text('.recap-stats');if(newLink&&(number===oldNumber||stats===oldStats))w.__mixed.push(number+' | '+stats);}).observe(document.body,{subtree:true,childList:true,attributes:true,characterData:true});},[exportLinks,before.totals[0],before.totals[1]] as const);
  await page.getByRole('button',{name:'Filters'}).click();await page.getByRole('combobox',{name:'Skip evidence',exact:true}).selectOption('yes');await asked;
  for(let i=0;i<5;i++){
    const now=await screen(page);
    const mixed=now.links.some(h=>h.includes('skipped=yes'))&&now.totals.length>0;
    expect(mixed,`totals ${JSON.stringify(now.totals)} shown beside links for the new filter ${JSON.stringify(now.links)}`).toBe(false);
    expect(now.totals.join('|'),'old totals still on screen while the new filter loads').not.toBe(before.totals.join('|'));
    await page.waitForTimeout(100);
  }
  await expect(page.getByRole('status',{name:'Loading listening statistics'})).toBeVisible();
  release();
  await expect(page.locator('.recap-number')).toBeVisible();
  const after=await screen(page);
  expect(after.links.length).toBeGreaterThan(0);expect(after.links.every(h=>h.includes('skipped=yes'))).toBe(true);
  expect(after.totals.join('|')).not.toBe(before.totals.join('|'));
  // Both watched values change between the filters, so the watch below cannot flag a correct render.
  expect(after.totals[0]).not.toBe(before.totals[0]);expect(after.totals[1]).not.toBe(before.totals[1]);
  expect(await page.evaluate(()=>(window as unknown as {__mixed:string[]}).__mixed),'a render paired the old total with a new-filter link').toEqual([]);
  expect(errors).toEqual([]);
});
