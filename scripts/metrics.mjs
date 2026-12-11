// Offline DEV metrics (labelled as such). For Meko numbers: MEKO_SMOKE_ALL=1 npm run meko:smoke
import { Custody, metrics } from '../src/core.mjs';
import { LocalDevAdapter } from '../src/adapters.mjs';
import { caseById } from '../src/data.mjs';
const e = new Custody(new LocalDevAdapter(), { runLabel: 'metrics' }); await e.init();
const traces = await e.runAll();
const again = new Custody(new LocalDevAdapter(), { runLabel: 'metrics' }); await again.init();
const replay = await again.runAll();
const same = traces.filter((t,i)=>t.decision===replay[i].decision && t.steps.map(s=>s.hash).join()===replay[i].steps.map(s=>s.hash).join()).length;
const c = new Custody(new LocalDevAdapter(), { runLabel: 'control' }); await c.init();
const control = await c.runAll({ ignoreMemory:true, record:false });
console.log(JSON.stringify({ ...await metrics(e, traces, { replay: `${same}/${traces.length} identical decisions and step hashes` }),
  controlArmMemoryOffMisses: control.filter(t=>t.decision!==caseById(t.caseId).expected).map(t=>t.caseId) }, null, 1));
