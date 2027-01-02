// Executed as the body of an async function by WebKit.m.
const find = selector => document.querySelector(selector)
const frame = () => new Promise(resolve => {
  const timer = setTimeout(resolve, 50)
  requestAnimationFrame(() => { clearTimeout(timer); resolve() })
})
const issues = []
const active = () => find('.navitem.active')?.hash.split('/')[0].slice(1)
async function click(page) {
  const link = selector => find(selector + '[href^="#' + page + '"]')
  if (innerWidth > 860) return link('.navitem').click()
  if (link('.mobile-tab')) return link('.mobile-tab').click()
  find('.mobile-bottom-nav button').click()
  await until(() => find('.mobile-app-sheet.is-open') && !find('.mobile-app-sheet').hasAttribute('inert'))
  link('.mobile-app-tile').click()
}
async function until(ready) {
  const end = performance.now() + 4000
  while (!ready()) {
    if (performance.now() > end) throw new Error(location.hash + ' ' + ready)
    await frame()
  }
}

await until(() => active() === 'overview' && find('.navitem[href^="#monitor"]'))
const order = selector => Array.from(document.querySelectorAll(selector), link => link.hash.split('/')[0].slice(1)).join(',')
for (const selector of ['.navitem', '.mobile-app-tile']) {
  if (order(selector) !== 'overview,studio,timeline,review,topics,meetings,hotboard,cover,skills,analytics,expenses,attendance,feedback,monitor') issues.push(selector + ' order')
}
if (find('a[href^="#deals"]') || find('a[href^="#tasks"]')) issues.push('hidden modules still visible')
if (order('.mobile-tab[href]') !== 'overview,studio,review,topics') issues.push('mobile tabs')
if (find('.navitem[href^="#review"]').previousElementSibling.textContent !== '内容工具') issues.push('review group')
await click('review')
await until(() => active() === 'review')
if (find('.breadcrumbs-root') || find('.breadcrumbs-sep') || find('.breadcrumbs h1')?.textContent !== '审片中台') issues.push('review breadcrumb')
if (innerWidth > 860 && (!find('.sidebar .nav-toggle') || find('.topbar .nav-toggle'))) issues.push('nav toggle placement')
await click('studio')
await until(() => find('.studio textarea'))
const input = find('.studio textarea')
Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '保留工作稿')
input.dispatchEvent(new Event('input', { bubbles: true }))
await frame()

function sample() {
  const text = find('main')?.innerText.trim()
  if (!text || /正在(读取选题|加载…|读取数据来源|读取报销记录|读取上报记录|读取监控记录)/.test(text)) issues.push(location.hash + ' loading')
  requestAnimationFrame(sample)
}
sample()
await click('topics')
await frame()
await click('overview')
await until(() => active() === 'overview' && find('.navitem[href^="#monitor"]'))
await new Promise(resolve => setTimeout(resolve, 250))
if (active() !== 'overview') issues.push('late response')

await click('topics')
await until(() => find('.topic-row img')?.naturalWidth)
const image = find('.topic-row img')
scrollTo(0, 420)
await frame()
await frame()
for (const page of ['skills', 'analytics', 'expenses', 'attendance', 'monitor', 'timeline', 'topics']) {
  await click(page)
  await until(() => active() === page)
  if (find('.breadcrumbs h1[title], .breadcrumb-subtitle')) issues.push(page + ' explanatory subtitle')
  if (Boolean(find('.topbar [aria-label="推荐流量标签"]')) !== (page === 'monitor')) issues.push(page + ' traffic tags entry')
  if (location.hash.split('/')[0] !== '#' + page) issues.push(page + ' URL')
}
if (scrollY !== 420) issues.push('scroll ' + scrollY)
if (image !== find('.topic-row img') || !image.naturalWidth) issues.push('thumbnail')
await click('studio')
await until(() => active() === 'studio')
if (input !== find('.studio textarea') || input.value !== '保留工作稿') issues.push('draft')
history.back()
await until(() => active() === 'topics')
history.forward()
await until(() => active() === 'studio')
if (innerWidth > 860) {
  await click('overview')
  await until(() => find('.project-table .project-edit-icon'))
  const editBtn = find('.project-table .project-edit-icon')
  const editStyle = getComputedStyle(editBtn)
  if (editBtn.textContent.trim() !== '' || !editBtn.querySelector('svg') || editBtn.dataset.variant !== 'ghost' || parseFloat(editStyle.borderTopWidth) > 0) {
    issues.push('project edit button should be borderless icon-only')
  }
  if (find('.project-table .project-tags')?.querySelectorAll('[data-slot="badge"]').length !== 2) {
    issues.push('project table multi categories display')
  }
  if (find('.project-table .owners-list')?.querySelectorAll('.owner').length !== 2) {
    issues.push('project table multi owners display')
  }
  editBtn.click()
  await until(() => find('.edit-form fieldset'))
  const legends = Array.from(document.querySelectorAll('.edit-form fieldset legend'), el => el.textContent)
  if (!legends.includes('项目类型') || !legends.includes('负责人')) {
    issues.push('editor multi-select fieldsets missing: ' + legends.join(','))
  }
  find('.dialog-close')?.click()
  await until(() => !find('.edit-form'))

  find('.sidebar-download-entry')?.click()
  await until(() => find('.install-guide-dialog a[data-slot="button"][data-variant="default"]'))
  const primaryLink = find('.install-guide-dialog a[data-slot="button"][data-variant="default"]')
  const style = getComputedStyle(primaryLink)
  if (style.color === style.backgroundColor || style.color !== 'rgb(255, 255, 255)') {
    issues.push('primary link button color ' + style.color + ' on ' + style.backgroundColor)
  }
  find('.install-guide-dialog .dialog-close')?.click()
  await until(() => !find('.install-guide-dialog'))
}
for (const hidden of ['deals', 'deals/legacy-99', 'tasks', 'tasks/sub-1']) {
  await click('review')
  await until(() => active() === 'review' && location.hash === '#review')
  location.hash = '#' + hidden
  await until(() => active() === 'overview' && location.hash === '#overview')
  history.back()
  await until(() => active() === 'review' && location.hash === '#review')
}
window.navigationIssues = issues
