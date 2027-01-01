import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dateValue, monthDays, shiftMonth } from '../src/components/ui/date-values.js'

test('日期输入支持纯数字，拦截无效日期、月份和时刻', () => {
  assert.equal(dateValue('date', '20280229'), '2028-02-29')
  assert.equal(dateValue('date', '2027-02-29'), '')
  assert.equal(dateValue('date', '20270431'), '')
  assert.equal(dateValue('month', '202712'), '2027-12')
  assert.equal(dateValue('month', '2027-13'), '')
  assert.equal(dateValue('time', '915'), '09:15')
  assert.equal(dateValue('time', '23:59'), '23:59')
  assert.equal(dateValue('time', '24:00'), '')
  assert.equal(dateValue('time', '1060'), '')
  assert.equal(dateValue('time', ''), '')
})

test('日历周一为首列，闰年和平年、月末和跨年切换正确', () => {
  assert.deepEqual(monthDays('2027-02'), { offset:0, count:28 })
  assert.deepEqual(monthDays('2028-02'), { offset:1, count:29 })
  assert.deepEqual(monthDays('2027-08'), { offset:6, count:31 })
  assert.equal(shiftMonth('2027-01', -1), '2026-12')
  assert.equal(shiftMonth('2027-12', 1), '2028-01')
  assert.equal(shiftMonth('2028-02', 12), '2029-02')
})
