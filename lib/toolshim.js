/**
 * defineTool 的最小等价实现（不依赖 @deepseek-ai/dsh-tools）
 *
 * ★ 为什么要有这个文件：
 *   `dsh plugin add <本地路径>` 走的是 pnpm link，peerDependencies **不会**
 *   从目标 profile 的 node_modules 解析。所以插件里写
 *   `import { defineTool } from '@deepseek-ai/dsh-tools'`，
 *   在别人的机器上会直接 `Cannot find package`。
 *
 *   原来我的机器能跑，是因为手工建了 junction。
 *   要让"别人拿到就能装"，就不能依赖那个包 —— 于是把它做的那一小部分自己实现。
 *
 * ★ 它只做官方的这两步：
 *   1. parameters spec（{字段: {type, required, description}}）→ JSON Schema
 *   2. output.schema spec → JSON Schema（把逐字段的 required:true 提成顶层 required 数组）
 *
 * ★ 等价性由 _selftest.mjs 验证：同一个工具体，shim 与官方 defineTool
 *   产出的 parameters / output.schema 必须逐字段相同。不一致就 FAIL。
 */

/** 单个属性：剥掉 spec 专有的 required，递归处理嵌套 properties */
function compileProperty(spec) {
  if (!spec || typeof spec !== 'object') return spec;
  const { required, ...rest } = spec; // required 提到上一层
  const out = { ...rest };
  if (out.properties) {
    const nested = compilePropertyMap(out.properties);
    out.properties = nested.properties;
    if (nested.required) out.required = nested.required;
  }
  return out;
}

/** property map → { properties, required[] } */
function compilePropertyMap(map) {
  const properties = {};
  const required = [];
  for (const [key, value] of Object.entries(map || {})) {
    properties[key] = compileProperty(value);
    if (value && value.required === true) required.push(key);
  }
  return { properties, required: required.length ? required : undefined };
}

/** parameters: 一律当作 property map */
export function parametersToJsonSchema(spec) {
  const c = compilePropertyMap(spec);
  return {
    type: 'object',
    properties: c.properties,
    ...(c.required === undefined ? {} : { required: c.required }),
  };
}

/** output.schema: 可能是 schema 形状（有 properties），也可能是 property map */
export function valueToJsonSchema(spec) {
  if (!spec || typeof spec !== 'object') return spec;
  if (spec.properties) {
    const c = compilePropertyMap(spec.properties);
    return {
      ...spec,
      properties: c.properties,
      ...(c.required === undefined ? {} : { required: c.required }),
    };
  }
  return parametersToJsonSchema(spec);
}

/**
 * defineTool 的替身。
 *
 * 官方还会做 assertSupportedJsonSchema 和参数运行时校验；
 * 这里省略 —— 我的工具体参数都很简单，缺的是"能装上"，不是"多一层防御"。
 */
export function defineTool(options) {
  if (!options || typeof options.name !== 'string') throw new Error('defineTool: 缺 name');
  return {
    ...options,
    parameters: parametersToJsonSchema(options.parameters),
    output: {
      ...options.output,
      schema: valueToJsonSchema(options.output?.schema),
    },
  };
}
