/**
 * schema-flatten 自测。用 node lib/schema-flatten.test.mjs 跑。
 * 只验证「不破坏」与「该改的改对」两件事。
 */
import assert from 'node:assert/strict'
import { flattenSchema, flattenRequestBody, normalizeParameters } from './schema-flatten.js'

let pass = 0
const t = (name, fn) => {
  try {
    fn()
    pass += 1
    console.log(`  ok  ${name}`)
  } catch (e) {
    console.log(`  FAIL ${name}\n       ${e.message}`)
    process.exitCode = 1
  }
}

console.log('== 不该改的（回归保护）')

t('纯 object 原样保留', () => {
  const s = { type: 'object', properties: { a: { type: 'string', description: 'A' } }, required: ['a'] }
  assert.deepEqual(flattenSchema(s), s)
})

t('enum 与 description 保留', () => {
  const s = { type: 'object', properties: { c: { type: 'string', enum: ['x', 'y'], description: '选一个' } } }
  const r = flattenSchema(s)
  assert.deepEqual(r.properties.c.enum, ['x', 'y'])
  assert.equal(r.properties.c.description, '选一个')
})

t('嵌套 object 不受影响', () => {
  const s = {
    type: 'object',
    properties: {
      o: { type: 'object', properties: { i: { type: 'integer' } }, additionalProperties: false },
    },
  }
  assert.deepEqual(flattenSchema(s), s)
})

console.log('== 该改的（目标修复）')

t('oneOf[string,null] 收敛为 string', () => {
  const r = flattenSchema({ oneOf: [{ type: 'string' }, { type: 'null' }] })
  assert.equal(r.type, 'string')
  assert.equal(r.oneOf, undefined)
})

t('oneOf[integer,null] 收敛为 integer', () => {
  const r = flattenSchema({ oneOf: [{ type: 'integer' }, { type: 'null' }] })
  assert.equal(r.type, 'integer')
})

t('oneOf 多实型挑 object', () => {
  const r = flattenSchema({
    oneOf: [
      { type: 'object', properties: { a: { type: 'string' } } },
      { type: 'string' },
      { type: 'null' },
    ],
  })
  assert.equal(r.type, 'object')
  assert.ok(r.properties.a)
})

t('type 数组收敛', () => {
  assert.equal(flattenSchema({ type: ['string', 'null'] }).type, 'string')
  assert.equal(flattenSchema({ type: ['null', 'integer'] }).type, 'integer')
})

t('type:json 变 object', () => {
  assert.equal(flattenSchema({ type: 'json' }).type, 'object')
})

t('anyOf 同样收敛', () => {
  const r = flattenSchema({ anyOf: [{ type: 'number' }, { type: 'null' }] })
  assert.equal(r.type, 'number')
})

t('allOf 合并 properties', () => {
  const r = flattenSchema({
    allOf: [
      { type: 'object', properties: { a: { type: 'string' } } },
      { type: 'object', properties: { b: { type: 'number' } } },
    ],
  })
  assert.equal(r.type, 'object')
  assert.ok(r.properties.a && r.properties.b)
})

t('保留 oneOf 节点上的 description', () => {
  const r = flattenSchema({ oneOf: [{ type: 'string' }, { type: 'null' }], description: '可空字段' })
  assert.equal(r.type, 'string')
  assert.equal(r.description, '可空字段')
})

t('required 引用不存在的属性会被剔除', () => {
  const r = flattenSchema({ type: 'object', properties: { a: { type: 'string' } }, required: ['a', 'zzz'] })
  assert.deepEqual(r.required, ['a'])
})

t('空 schema 补成 object', () => {
  assert.deepEqual(flattenSchema({}), { type: 'object' })
})

t('properties 无 type 补 object', () => {
  const r = flattenSchema({ properties: { a: { type: 'string' } } })
  assert.equal(r.type, 'object')
})

t('深层嵌套里的 oneOf 也会被处理', () => {
  const r = flattenSchema({
    type: 'object',
    properties: {
      deep: {
        type: 'object',
        properties: {
          v: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        },
      },
    },
  })
  assert.equal(r.properties.deep.properties.v.type, 'string')
})

t('additionalProperties 对象降级为 true', () => {
  const r = flattenSchema({ type: 'object', properties: {}, additionalProperties: { type: 'string' } })
  assert.equal(r.additionalProperties, true)
})

console.log('== 请求体层')

t('无 tools 时原样返回', () => {
  const b = { model: 'm', messages: [] }
  assert.equal(flattenRequestBody(b).changed, 0)
  assert.deepEqual(flattenRequestBody(b).body, b)
})

t('有 tools 时只改 parameters', () => {
  const body = {
    model: 'SCNet-Max',
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 32,
    tools: [
      {
        type: 'function',
        function: {
          name: 'str_replace_editor',
          description: 'd',
          parameters: {
            type: 'object',
            properties: { file_text: { oneOf: [{ type: 'string' }, { type: 'null' }] } },
          },
        },
      },
    ],
  }
  const { body: out, changed } = flattenRequestBody(body)
  assert.equal(changed, 1)
  assert.equal(out.tools[0].function.parameters.properties.file_text.type, 'string')
  assert.equal(out.max_tokens, 32)
  assert.deepEqual(out.messages, body.messages)
  assert.equal(out.tools[0].function.description, 'd')
})

t('幂等：重复压平结果不变', () => {
  const s = {
    type: 'object',
    properties: { v: { oneOf: [{ type: 'string' }, { type: 'null' }] } },
  }
  const once = flattenSchema(s)
  const twice = flattenSchema(once)
  assert.deepEqual(once, twice)
})


console.log('== 裸参数 map 修复')

t('裸 map 被包成 object+properties', () => {
  const bare = {
    ids: { type: 'array', items: { type: 'string' }, required: true },
    mode: { type: 'string', required: true },
    deleteFiles: { type: 'boolean', description: 'x' },
  }
  const r = flattenSchema(normalizeParameters(bare))
  assert.equal(r.type, 'object')
  assert.ok(r.properties.ids && r.properties.mode && r.properties.deleteFiles)
  assert.deepEqual(r.required, ['ids', 'mode'])
  assert.equal(r.properties.ids.required, undefined)
})

t('正常 object schema 不被误包', () => {
  const good = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }
  assert.deepEqual(normalizeParameters(good), good)
})

t('真实 manage_deletion_clean 形态', () => {
  const raw = {
    ids: { type: 'array', items: { type: 'string' }, required: true },
    mode: { type: 'string', required: true },
    deleteFiles: { type: 'boolean' },
    deleteExtraFiles: { type: 'boolean' },
    confirm: { type: 'boolean', required: true },
  }
  const r = normalizeParameters(raw)
  assert.equal(r.type, 'object')
  assert.deepEqual(r.required, ['ids', 'mode', 'confirm'])
})

console.log(`\n通过 ${pass} 项`)
