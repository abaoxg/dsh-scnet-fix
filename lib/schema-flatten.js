/**
 * JSON Schema 压平器 —— 本插件的核心。
 *
 * 背景：pi-ai 的 openai-completions 适配器按标准 JSON Schema 生成工具参数，
 * 大量使用 `oneOf: [{type:"string"}, {type:"null"}]` 这类可空表达。SCNet 网关
 * 的 schema 解析器只实现子集，遇到它会回 `400 invalid_request_error`
 * `code:"10013"`（文案有时是 "The schema must be a valid JSON Schema."，
 * 有时只是笼统的 "Invalid request parameters"）。
 *
 * 本模块把树里这些"网关吃不下的"节点就地改写成语义等价的简单形态，
 * 保证：
 *   1. 绝不让本来能通过的 schema 变坏（只改白名单内的形态）；
 *   2. 保留全部 description / required / enum 等说明信息；
 *   3. 多分支 oneOf 合并为"最宽"的单分支，宁可放宽也不丢字段。
 *
 * @module lib/schema-flatten
 */

/** 可以安全内联进 properties 的简单类型。 */
const SCALARS = new Set(['string', 'number', 'integer', 'boolean', 'null', 'array', 'object'])

/** 判断是不是纯 JSON 对象（排除数组与 null）。 */
function isRecord(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * 取一个 schema 分支的"类型标记"，用于 oneOf 归并。
 * 返回 null 表示该分支没有显式 type。
 */
function typeOf(node) {
  if (!isRecord(node)) return null
  const t = node.type
  if (typeof t === 'string') return t
  if (Array.isArray(t)) return t.length === 1 ? String(t[0]) : null
  return null
}

/** 去掉一个分支里的 oneOf / anyOf / allOf 外壳，只留它的有效类型与属性。 */
function unwrapBranch(branch) {
  if (!isRecord(branch)) return null
  if (Array.isArray(branch.oneOf)) {
    const inner = branch.oneOf.map(unwrapBranch).filter(Boolean)
    return inner.length === 1 ? inner[0] : pickWidest(inner)
  }
  if (Array.isArray(branch.anyOf)) {
    const inner = branch.anyOf.map(unwrapBranch).filter(Boolean)
    return inner.length === 1 ? inner[0] : pickWidest(inner)
  }
  if (Array.isArray(branch.allOf)) {
    // allOf 是交集：逐分支归并 properties 与 required，其余键只取第一个出现的，
    // 避免后序分支把前序的键覆盖掉（尤其 type）。
    const merged = {}
    let props
    const req = new Set()
    for (const part of branch.allOf) {
      const u = unwrapBranch(part)
      if (!isRecord(u)) continue
      for (const [k, v] of Object.entries(u)) {
        if (k === 'properties' && isRecord(v)) {
          props = { ...(props || {}), ...v }
        } else if (k === 'required' && Array.isArray(v)) {
          for (const r of v) req.add(r)
        } else if (!Object.hasOwn(merged, k)) {
          merged[k] = v
        }
      }
    }
    if (props) merged.properties = props
    if (req.size) merged.required = [...req]
    return Object.keys(merged).length ? merged : null
  }
  return head(branch)
}

/** 只保留一个分支自身的键（不递归），供归并使用。 */
function head(node) {
  if (!isRecord(node)) return null
  const out = {}
  for (const [k, v] of Object.entries(node)) {
    if (k === 'oneOf' || k === 'anyOf' || k === 'allOf') continue
    out[k] = v
  }
  return out
}

/**
 * 从多个分支里挑"最宽"的那个。
 * 规则：非 null 的类型优先（null 分支是可空标记，不是真正的选择）；
 * 其次 object 优先（能带 properties，信息量最大）；最后取第一个。
 */
function pickWidest(branches) {
  if (!branches.length) return null
  const real = branches.filter((b) => typeOf(b) !== 'null')
  const pool = real.length ? real : branches
  const obj = pool.find((b) => typeOf(b) === 'object')
  if (obj) return obj
  return pool[0]
}

/**
 * 把 `type: [...]` 数组收敛成单个类型。
 * `["string","null"]` → `"string"`；多类型取第一个非 null。
 */
function collapseTypeArray(types) {
  const list = types.map(String)
  const nonNull = list.filter((t) => t !== 'null')
  const pick = nonNull.length ? nonNull[0] : 'null'
  return pick
}

/**
 * 递归压平一棵 schema 树。
 *
 * @param {unknown} input 任意 schema 节点
 * @param {number} depth 递归深度（防御环与过深结构）
 * @returns {unknown} 压平后的等价节点
 */
export function flattenSchema(input, depth = 0) {
  if (depth > 24) return { type: 'object', properties: {} }
  if (!isRecord(input)) return input

  // 1) oneOf / anyOf：归并成一个分支，再继续压平它
  if (Array.isArray(input.oneOf) && input.oneOf.length) {
    const inner = input.oneOf.map(unwrapBranch).filter(Boolean)
    const merged = pickWidest(inner)
    const rest = head(input)
    const base = merged ? { ...rest, ...merged } : { ...rest }
    return flattenSchema(stripComposites(base), depth + 1)
  }
  if (Array.isArray(input.anyOf) && input.anyOf.length) {
    const inner = input.anyOf.map(unwrapBranch).filter(Boolean)
    const merged = pickWidest(inner)
    const rest = head(input)
    const base = merged ? { ...rest, ...merged } : { ...rest }
    return flattenSchema(stripComposites(base), depth + 1)
  }
  if (Array.isArray(input.allOf) && input.allOf.length) {
    const merged = unwrapBranch({ allOf: input.allOf })
    const rest = head(input)
    const base = merged ? { ...rest, ...merged } : { ...rest }
    return flattenSchema(stripComposites(base), depth + 1)
  }

  const out = {}

  // 2) type 数组合并成标量
  if (Object.hasOwn(input, 'type')) {
    if (Array.isArray(input.type)) {
      out.type = collapseTypeArray(input.type)
    } else {
      out.type = input.type
    }
  }

  // 3) `type:"json"` 是 DSH 作者侧的"任意 JSON"标记，
  //    网关不认识，落成 object 更安全（保留 properties 时也能被接受）。
  if (out.type === 'json') out.type = 'object'

  // 4) 其余键原样带过去，但递归处理已知的 schema 容器
  for (const [key, value] of Object.entries(input)) {
    if (key === 'type' || key === 'oneOf' || key === 'anyOf' || key === 'allOf') continue
    if (key === 'properties' && isRecord(value)) {
      const props = {}
      for (const [pk, pv] of Object.entries(value)) props[pk] = flattenSchema(pv, depth + 1)
      out.properties = props
    } else if (key === 'items') {
      out.items = Array.isArray(value)
        ? value.map((v) => flattenSchema(v, depth + 1))
        : flattenSchema(value, depth + 1)
    } else if (key === 'additionalProperties') {
      // 网关偶尔只接受 boolean；对象形态降级成 true 以免被拒。
      out.additionalProperties = typeof value === 'boolean' ? value : true
    } else if (key === 'patternProperties' || key === 'dependentSchemas' || key === '$defs' || key === 'definitions') {
      // 保持结构但递归，避免里面的 oneOf 漏网。
      if (isRecord(value)) {
        const sub = {}
        for (const [sk, sv] of Object.entries(value)) sub[sk] = flattenSchema(sv, depth + 1)
        out[key] = sub
      }
    } else {
      out[key] = value
    }
  }

  // 5) 有 properties 却没有 type：补 object，网关对无 type 的对象不友好
  if (isRecord(out.properties) && out.type === undefined) out.type = 'object'

  // 6) required 必须是 properties 里真实存在的键，否则网关校验会挑刺
  if (Array.isArray(out.required)) {
    const declared = isRecord(out.properties) ? out.properties : {}
    const kept = out.required.filter((k) => typeof k === 'string' && Object.hasOwn(declared, k))
    if (kept.length) out.required = [...new Set(kept)]
    else delete out.required
  } else if (out.required !== undefined) {
    delete out.required
  }

  // 7) 空对象 {} 会让部分网关报"不是合法 JSON Schema"，补成 object
  if (Object.keys(out).length === 0) return { type: 'object' }

  return out
}

/** 去掉节点上的复合关键字（归并前用，避免无限递归）。 */
function stripComposites(node) {
  if (!isRecord(node)) return node
  const out = {}
  for (const [k, v] of Object.entries(node)) {
    if (k === 'oneOf' || k === 'anyOf' || k === 'allOf') continue
    out[k] = v
  }
  return out
}

/**
 * 处理一整个 chat/completions 请求体：只动 tools[].function.parameters，
 * 其它字段一律原样透传，避免误伤。
 *
 * @param {unknown} body 解析后的请求体
 * @returns {{body: unknown, changed: number}} 改写后的体与改动计数
 */
export function flattenRequestBody(body) {
  if (!isRecord(body)) return { body, changed: 0 }
  if (!Array.isArray(body.tools) || body.tools.length === 0) return { body, changed: 0 }

  let changed = 0
  const tools = body.tools.map((tool) => {
    if (!isRecord(tool) || !isRecord(tool.function)) return tool
    const params = tool.function.parameters
    if (!isRecord(params)) return tool
    const before = JSON.stringify(params)
    const after = normalizeParameters(params)
    const afterText = JSON.stringify(after)
    if (before !== afterText) changed += 1
    return { ...tool, function: { ...tool.function, parameters: after } }
  })

  return { body: { ...body, tools }, changed }
}

/**
 * 把「裸参数 map」包成规范的对象 schema。
 *
 * 有些工具（例如 manage_deletion_clean / *_files / *_scan / *_trash）把参数
 * 直接铺在 parameters 顶层，形如：
 *
 *     { ids: { type:"array", required:true }, mode: { type:"string", required:true } }
 *
 * 这不是合法的 JSON Schema（缺少 type:"object" 与 properties 包裹），
 * SCNet 网关会直接回 400 / code 10013。这里识别该形态并补成：
 *
 *     { type:"object", properties:{...}, required:[...] }
 *
 * 同时把属性里 DSH 的 `required: true` 标记提升到顶层 required 数组。
 *
 * @param {Record<string, unknown>} params
 * @returns {unknown}
 */
export function normalizeParameters(params) {
  const RESERVED = new Set([
    'type',
    'properties',
    'required',
    'items',
    'additionalProperties',
    'oneOf',
    'anyOf',
    'allOf',
    'enum',
    'const',
    'description',
    'title',
    'default',
    '$ref',
    '$defs',
    'definitions',
    'format',
    'minimum',
    'maximum',
    'pattern',
    'minItems',
    'maxItems',
    'maxLength',
    'minLength',
    'uniqueItems',
    'nullable',
    'examples',
    'deprecated',
    'readOnly',
    'writeOnly',
  ])

  const keys = Object.keys(params)
  const looksBare =
    !Object.hasOwn(params, 'type') &&
    !Object.hasOwn(params, 'properties') &&
    keys.length > 0 &&
    keys.every((k) => RESERVED.has(k) || isRecord(params[k]))

  if (!looksBare) return flattenSchema(params)

  // 裸 map：每个键都是一个属性定义
  const properties = {}
  const required = []
  for (const [key, value] of Object.entries(params)) {
    if (!isRecord(value)) continue
    const { required: isReq, ...rest } = value
    properties[key] = flattenSchema(rest)
    if (isReq === true) required.push(key)
  }

  const out = { type: 'object', properties }
  if (required.length) out.required = required
  return out
}
