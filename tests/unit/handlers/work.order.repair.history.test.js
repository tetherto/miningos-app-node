'use strict'

const test = require('brittle')
const { replaceWorkOrderPart } = require('../../../workers/lib/server/handlers/work.order.replace.handlers')
const { submitWorkOrderAction, repairBatchActionUID } = require('../../../workers/lib/server/lib/work.orders')
const { WO_RACK, userMeta, part, buildHbmCtx } = require('../helpers/hbm')

const TANK = 'acme.container'
const REPAIR_UID = /^\d+-wo-1-repair$/

const outHb = () => part('hashboard', 'hb-out', { subType: 'A3197', serialNum: 'HB-OUT', parentDeviceModel: 'av', location: TANK, pos: '1_75', status: 'faulty' })
const spareHb = () => part('hashboard', 'hb-new', { subType: 'A3197', serialNum: 'SN-hb-new', parentDeviceModel: 'av', status: 'ok_repaired' })
const hbmWo = () => ({
  id: 'wo-1',
  code: 'IVI-5-0001',
  type: 'inventory-work_order',
  rack: WO_RACK,
  info: {
    type: 5,
    status: 'open',
    deviceType: 'hashboard',
    deviceIdentifier: 'HB-OUT',
    devicePos: '1_75',
    partsMoves: [{ partId: 'hb-out', partCode: 'HASHBOARD-hb-out', role: 'diagnosis', ts: 1, user: 'op@test' }]
  }
})
const request = () => ({ ...userMeta('tech@test'), params: { id: 'wo-1' }, body: { replacementPartId: 'hb-new', toLocation: 'site.lab' } })

// The done actions the ork would list for the pushes a flow made.
const doneActions = (flow) => flow.pushed.map((push, i) => ({
  id: 1000 + i,
  batchActionUID: push.batchActionUID,
  action: push.action,
  params: push.params,
  votesPos: [push.voter]
}))

// Mirrors how moria-app-ui builds Repair History (Views/Inventory/Repairs/
// hooks/repairHistoryData.utils.ts, app/utils/actionUtils.ts): done actions
// whose UID ends in -repair, grouped by UID; the WO from the first action that
// names one; a removal is info.parentDeviceId === null; the Added / Removed
// rows come from the WO's out / replacement moves for the batch's parts.
function repairHistory (actions, workOrdersById) {
  const groups = new Map()
  for (const action of actions) {
    if (typeof action.batchActionUID !== 'string' || !action.batchActionUID.endsWith('-repair')) continue
    if (!groups.has(action.batchActionUID)) groups.set(action.batchActionUID, [])
    groups.get(action.batchActionUID).push(action)
  }
  return [...groups.values()].map((params) => {
    const workOrderId = params.map(a => a.params[0].info?.workOrderId ?? a.params[0].workOrderId).find(Boolean)
    const removals = params.filter(a => a.params[0].info?.parentDeviceId === null).length
    const partIds = new Set(params.map(a => a.params[0].id))
    const rows = {}
    for (const move of workOrdersById[workOrderId]?.info?.partsMoves || []) {
      if (!partIds.has(move.partId)) continue
      if (move.role === 'out') rows[move.partId] = 'Removed'
      if (move.role === 'replacement') rows[move.partId] = 'Added'
    }
    return {
      workOrderId,
      user: params[0].votesPos[0],
      changes: `${params.length - removals} Additions, ${removals} Removals`,
      rows
    }
  })
}

test('repair history: an HBM swap pushes both part updates under one repair batch UID', async (t) => {
  const things = [hbmWo(), outHb(), spareHb()]
  const flow = buildHbmCtx({ things })
  await replaceWorkOrderPart(flow.ctx, request())

  const [outPush, inPush, recordPush] = flow.pushed
  t.is(outPush.params[0].id, 'hb-out')
  t.is(inPush.params[0].id, 'hb-new')
  t.ok(REPAIR_UID.test(outPush.batchActionUID), outPush.batchActionUID)
  t.is(inPush.batchActionUID, outPush.batchActionUID, 'one batch')
  t.is(recordPush.params[0].id, 'wo-1')
  t.absent('batchActionUID' in recordPush, 'the work order write is not part of the repair')
  t.is(outPush.params[0].info.parentDeviceId, null, 'the out update reads as a removal')
  t.absent('parentDeviceId' in inPush.params[0].info, 'the replacement reads as an addition')
  t.is(things[1].info.parentDeviceId, null, 'the out part is left with no parent')
})

test('repair history: the swap appears with its WO and user, the out part Removed and the replacement Added', async (t) => {
  const things = [hbmWo(), outHb(), spareHb()]
  const flow = buildHbmCtx({ things })
  await replaceWorkOrderPart(flow.ctx, request())

  const rows = repairHistory(doneActions(flow), { 'wo-1': things[0] })
  t.is(rows.length, 1)
  t.alike(rows[0], {
    workOrderId: 'wo-1',
    user: 'tech@test',
    changes: '1 Additions, 1 Removals',
    rows: { 'hb-out': 'Removed', 'hb-new': 'Added' }
  })
})

test('repair history: the rollback after a refused replacement is not tagged', async (t) => {
  const things = [hbmWo(), outHb(), spareHb()]
  const flow = buildHbmCtx({ things, callErrors: { 'hb-new': '[HRPC_ERR]=ERR_PART_POS_OCCUPIED' } })
  await t.exception(() => replaceWorkOrderPart(flow.ctx, request()), /ERR_PART_POS_OCCUPIED/)

  t.alike(flow.pushed.map(p => [p.params[0].id, REPAIR_UID.test(p.batchActionUID ?? '')]), [
    ['hb-out', true],
    ['hb-new', true],
    ['hb-out', false]
  ])
})

test('repair history: other work order writes carry no batch UID, so miner repairs are unchanged', async (t) => {
  const flow = buildHbmCtx({ things: [] })
  await submitWorkOrderAction(flow.ctx, userMeta(), 'updateThing', { id: 'wo-9', info: { status: 'closed' } })
  t.absent('batchActionUID' in flow.pushed[0])

  // A UI attach batch is read exactly as before.
  const uiBatch = [
    { id: 1, batchActionUID: '5-wo-3-repair', params: [{ id: 'psu-1', info: { parentDeviceId: 'miner-1', workOrderId: 'wo-3' } }], votesPos: ['ui@test'] },
    { id: 2, batchActionUID: '5-wo-3-repair', params: [{ id: 'psu-0', info: { parentDeviceId: null, workOrderId: 'wo-3' } }], votesPos: ['ui@test'] }
  ]
  const wo3 = { info: { partsMoves: [{ partId: 'psu-0', role: 'out' }, { partId: 'psu-1', role: 'replacement' }] } }
  t.alike(repairHistory(uiBatch, { 'wo-3': wo3 })[0].rows, { 'psu-0': 'Removed', 'psu-1': 'Added' })
})

test('repair history: the batch UID follows the ork format for repair batches', (t) => {
  t.is(repairBatchActionUID('wo-1', 1700000000000), '1700000000000-wo-1-repair')
  t.ok(/^\d+-wo-2-repair$/.test(repairBatchActionUID('wo-2')))
})
