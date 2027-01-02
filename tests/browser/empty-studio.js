// Executed as the body of an async function by WebKit.m.
async function waitFor(selector) {
  for (let i = 0; i < 160; i++) {
    const element = document.querySelector(selector)
    if (element) return element
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(selector + ' 未出现 ' + document.body.innerText.slice(-200))
}
const create = await waitFor('.studio-blank button')
create.click()
const dialog = await waitFor('[role="dialog"]')
window.navigationIssues = dialog.innerText.includes('新建项目') ? [] : [dialog.innerText]
