// A small stand-in for the n8n runtime, enough to execute the workflow JSON in n8n/deploy/ as n8n would: Schedule
// and Manual triggers, Code nodes (Run Once for All Items, with $input, $('Node').all()/first()/itemMatching() and
// $getWorkflowStaticData), HTTP Request nodes (one request per item, expressions, JSON body, query, On Error), IF
// nodes (true/false outputs) and sticky notes. Nodes that exist only in the live workflow (Outscraper, Claude,
// notifications) are given as `standIns`: async (items) => items.
//
// Paired items follow n8n's rules conservatively: HTTP Request and IF outputs pair with their input item; a Code
// node's output pairs only through an explicit pairedItem. itemMatching() walks that chain and fails, as n8n does,
// when it is broken. Any request to a host the router does not know fails the run.
const AsyncFunction = (async () => {}).constructor;

export class WorkflowError extends Error {}

function evaluate(value, json) {
  if (typeof value !== 'string' || !value.startsWith('=')) return value;
  const template = value.slice(1);
  const run = (expr) => new Function('$json', `return (${expr});`)(json);
  const whole = template.match(/^\{\{([\s\S]*)\}\}$/);
  if (whole && !whole[1].includes('{{')) return run(whole[1]);
  return template.replace(/\{\{([\s\S]+?)\}\}/g, (_, expr) => String(run(expr)));
}

/**
 * Runs one workflow from `start` (a trigger name) with `startItems`.
 * router(request) → { status, body } for every HTTP Request node; request = { node, method, url, query, body, credentials }.
 * Returns { runs: Map(name → [outputs per run]), last: name → items of output 0 of the last run, order }.
 */
export async function runWorkflow(workflowJson, { start, startItems = [{ json: {} }], standIns = {}, extraConnections = [],
  router, staticData = {} }) {
  const nodes = new Map(workflowJson.nodes.map((n) => [n.name, n]));
  for (const name of Object.keys(standIns)) if (!nodes.has(name)) nodes.set(name, { name, type: 'standIn' });
  const connections = structuredClone(workflowJson.connections);
  for (const [from, to, output = 0] of extraConnections) {
    if (!nodes.has(from) || !nodes.has(to)) throw new Error(`connection ${from} → ${to}: unknown node`);
    const main = (connections[from] ??= { main: [] }).main;
    while (main.length <= output) main.push([]);
    main[output].push({ node: to, type: 'main', index: 0 });
  }

  const parent = new WeakMap();
  const producer = new WeakMap();
  const lastOutput = new Map();
  const runs = new Map();
  const order = [];
  const mark = (items, node, parents) => items.map((item, i) => {
    const out = { json: item.json };
    producer.set(out, node);
    const p = parents(item, i);
    if (p) parent.set(out, p);
    return out;
  });

  const accessor = (current) => (name) => {
    if (!lastOutput.has(name)) throw new WorkflowError(`Referenced node "${name}" has not run`);
    const items = lastOutput.get(name);
    return {
      all: () => items,
      first: () => items[0],
      itemMatching: (index) => {
        let item = current[index];
        while (item && producer.get(item) !== name) item = parent.get(item);
        if (!item) throw new WorkflowError(`Paired item data for "${name}" unavailable (item ${index})`);
        return item;
      },
    };
  };

  async function execute(node, input) {
    switch (node.type) {
      case 'n8n-nodes-base.scheduleTrigger':
      case 'n8n-nodes-base.manualTrigger':
        return [mark(input, node.name, () => null)];
      case 'n8n-nodes-base.code': {
        const fn = new AsyncFunction('$input', '$', '$getWorkflowStaticData', node.parameters.jsCode);
        let result;
        try {
          result = await fn({ all: () => input, first: () => input[0] }, accessor(input), () => staticData);
        } catch (e) {
          throw new WorkflowError(`${node.name}: ${e.message}`);
        }
        if (!Array.isArray(result)) throw new WorkflowError(`${node.name}: did not return an array`);
        return [mark(result, node.name, (item) => (Number.isInteger(item.pairedItem?.item) ? input[item.pairedItem.item] : null))];
      }
      case 'n8n-nodes-base.if': {
        const condition = node.parameters.conditions.conditions[0];
        const outputs = [[], []];
        for (const item of input) {
          const left = evaluate(condition.leftValue, item.json);
          const { type, operation } = condition.operator;
          if (type === 'boolean' && typeof left !== 'boolean') {
            throw new WorkflowError(`${node.name}: ${condition.leftValue} is not a boolean (strict type validation)`);
          }
          const pass = type === 'boolean' && operation === 'true' ? left === true
            : type === 'string' && operation === 'equals' ? left === condition.rightValue
              : (() => { throw new WorkflowError(`${node.name}: unsupported condition`); })();
          outputs[pass ? 0 : 1].push(item);
        }
        return outputs.map((items) => mark(items, node.name, (item) => item));
      }
      case 'n8n-nodes-base.httpRequest': {
        const p = node.parameters;
        const out = [];
        for (const item of input) {
          const request = {
            node: node.name,
            method: p.method ?? 'GET',
            url: evaluate(p.url, item.json),
            query: Object.fromEntries((p.queryParameters?.parameters ?? []).map((q) => [q.name, evaluate(q.value, item.json)])),
            body: p.sendBody ? JSON.parse(evaluate(p.jsonBody, item.json)) : undefined,
            credentials: node.credentials,
          };
          let answer;
          try {
            answer = await router(request);
          } catch (e) {
            answer = { status: 599, body: { message: e.message } };
          }
          if (answer.status >= 200 && answer.status < 300) {
            out.push({ json: answer.body });
          } else if (node.onError === 'continueRegularOutput') {
            out.push({ json: { error: { message: `Request failed with status code ${answer.status}`, httpCode: String(answer.status),
              description: answer.body?.error ?? answer.body?.message ?? null } } });
          } else {
            throw new WorkflowError(`${node.name}: HTTP ${answer.status} ${JSON.stringify(answer.body).slice(0, 200)}`);
          }
        }
        return [mark(out, node.name, (_, i) => input[i])];
      }
      case 'standIn': {
        const result = await standIns[node.name](input);
        return [mark(result, node.name, (item) => (Number.isInteger(item.pairedItem?.item) ? input[item.pairedItem.item] : null))];
      }
      case 'n8n-nodes-base.stickyNote':
        return [[]];
      default:
        throw new WorkflowError(`${node.name}: node type ${node.type} is not supported by the simulator`);
    }
  }

  const queue = [[start, startItems]];
  while (queue.length) {
    const [name, input] = queue.shift();
    const node = nodes.get(name);
    if (!node) throw new WorkflowError(`Unknown node "${name}"`);
    const outputs = await execute(node, input);
    order.push(name);
    lastOutput.set(name, outputs[0]);
    (runs.get(name) ?? runs.set(name, []).get(name)).push(outputs);
    const targets = connections[name]?.main ?? [];
    outputs.forEach((items, index) => {
      if (items.length === 0) return; // n8n does not run a node without input items
      for (const link of targets[index] ?? []) queue.push([link.node, items]);
    });
  }
  const last = (name) => (lastOutput.get(name) ?? []).map((i) => i.json);
  return { runs, last, order };
}
