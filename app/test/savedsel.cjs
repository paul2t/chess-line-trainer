const { chromium } = require('playwright'); const path = require('path');
(async () => {
  const b = await chromium.launch(); const page = await (await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.goto('file://' + path.resolve('dist/index.html'));
  const t = async (sel) => (await page.locator(sel).allInnerTexts()).map((x) => x.replace(/\n+/g, ' ⏎ ')).join(' || ');
  const toast = async () => await page.locator('.toast').first().innerText().catch(() => '-');
  const store = (k) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) || 'null'), k);
  // White chapter + Black chapter
  await page.setInputFiles('input[type=file]', 'test/sample.pgn'); await page.waitForSelector('.modal');
  await page.click('.modal .btn.primary'); await page.waitForTimeout(200);
  await page.click('.side-tabs button:has-text("Black")');
  await page.setInputFiles('input[type=file]', 'test/caro.pgn'); await page.waitForSelector('.modal');
  await page.click('.modal .btn.primary'); await page.waitForTimeout(200);
  // Black: select two lines → Save → name
  const rows = page.locator('.card.file .lrow');
  if (!(await rows.count())) await page.locator('.card.file .fmain').first().click();
  await page.waitForTimeout(100);
  await page.locator('.lrow .cb').nth(0).click(); await page.locator('.lrow .cb').nth(1).click();
  console.log('selbar:', await t('.selbar'));
  await page.click('.selbar >> text=Save'); await page.waitForSelector('.modal .inp');
  console.log('input focused:', await page.evaluate(() => document.activeElement === document.querySelector('.modal .inp')));
  await page.keyboard.type('Caro main lines'); console.log('typed without clicking:', await page.inputValue('.modal .inp'));
  await page.fill('.modal .inp', 'Caro main lines'); await page.click('.modal .btn.primary'); await page.waitForTimeout(200);
  console.log('toast:', await toast(), '| saved list:', await t('.savedsel'));
  // Clear the selection, then apply the saved one
  await page.click('.selbar >> text=Clear'); await page.waitForTimeout(100);
  console.log('after clear, selbar:', await page.locator('.selbar').count());
  console.log('saved list open:', await t('.savedsel'));
  await page.click('.savedsel .srow .btn'); await page.waitForTimeout(150);
  console.log('applied:', await t('.selbar'), '| active:', await page.locator('.srow.active').count(), '| scope:', (await t('.scope')));
  // White tab: saved list not shown there; select a White line → Black selection cleared (one colour)
  await page.click('.side-tabs button:has-text("White")'); await page.waitForTimeout(150);
  console.log('white tab saved list count:', await page.locator('.savedsel').count(), '| selbar (black sel kept?):', await t('.selbar'));
  const wrows = page.locator('.card.file .lrow');
  if (!(await wrows.count())) await page.locator('.card.file .fmain').first().click();
  await page.waitForTimeout(100);
  await page.locator('.lrow .cb').nth(0).click(); await page.waitForTimeout(200);
  const sel = await store('clt.selection.v1');
  console.log('after selecting a White line: selection size', sel.length, '| toast:', await toast(), '| selbar:', await t('.selbar'));
  // Save a White selection, same name allowed on the other colour
  await page.click('.selbar >> text=Save'); await page.fill('.modal .inp', 'Caro main lines'); await page.click('.modal .btn.primary'); await page.waitForTimeout(200);
  console.log('white saved:', await t('.savedsel .warnhead'));
  const saved = await store('clt.savedsel.v1');
  console.log('stored:', saved.map((s) => `${s.name}/${s.color}/${s.ids.length}`).join(', '));
  // rename + replace + delete via the menu
  await page.click('.srow .dots'); await page.waitForTimeout(100);
  console.log('menu:', await t('.sheet'));
  await page.click('.sheet >> text=Rename'); await page.fill('.modal .inp >> nth=-1', 'White idea'); await page.click('.modal .btn.primary >> nth=-1'); await page.waitForTimeout(150);
  console.log('renamed:', await t('.srow .sname'));
  await page.locator('.lrow .cb').nth(1).click(); await page.waitForTimeout(100);
  await page.click('.srow .dots'); await page.click('.sheet >> text=Replace with the current'); await page.waitForTimeout(150);
  console.log('replaced:', await t('.srow'), '| toast:', await toast());
  // Smart review from the saved selection
  await page.click('.srow .dots'); await page.click('.sheet >> text=Smart review this selection'); await page.waitForTimeout(1200);
  console.log('training:', await t('.tbar .tprog'));
  await page.click('.tbar .icon >> nth=0'); await page.waitForTimeout(300);
  // persistence across reload
  await page.reload(); await page.waitForTimeout(500);
  console.log('after reload (white tab):', await t('.savedsel .warnhead'));
  // delete
  await page.click('.srow .dots'); await page.click('.sheet >> text=Delete'); await page.waitForSelector('.modal .btn.danger'); await page.click('.modal .btn.danger'); await page.waitForTimeout(500);
  console.log('after delete, saved cards on white:', await page.locator('.savedsel').count(), '| stored:', (await store('clt.savedsel.v1')).map((s) => `${s.name}/${s.color}`).join(', '));
  // legacy mixed selection is normalised on load
  await page.evaluate(() => {
    const ch = JSON.parse(localStorage.getItem('clt.chapters.v2'));
    const ids = ch.map((c) => c.lines[0].id); localStorage.setItem('clt.selection.v1', JSON.stringify(ids)); sessionStorage.setItem('seeded', '1');
  });
  await page.reload(); await page.waitForTimeout(600);
  console.log('mixed legacy selection → size', (await store('clt.selection.v1')).length, 'of 2 (tab', await page.evaluate(() => JSON.parse(localStorage.getItem('clt.settings.v1')).libraryTab) + ')');
  await page.screenshot({ path: 'test/47-saved-selections.png' });
  console.log('errors', errs); await b.close();
})();
