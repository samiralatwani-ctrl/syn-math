// SYN Math engine worker: the reviewed Python kernel, executed off the UI thread.
//
// 0.3 changes
// * Pyodide is loaded from ./pyodide/ (next to this worker) when the deployment self-hosts it
//   (scripts/vendor_pyodide.py), otherwise from the pinned jsDelivr release.
// * When the page is cross-origin isolated the UI passes a SharedArrayBuffer;
//   writing 2 into it raises KeyboardInterrupt inside Python, so a timeout or
//   a cancel stops only the computation and the runtime stays loaded (A3-02).
// * Non-input engine failures are classified by the kernel and no longer
//   discard the runtime (A3-01).
const PYODIDE_VERSION = '0.29.0';
const KERNEL_VERSION = '0.3.0';
const CDN = 'https://cdn.jsdelivr.net/pyodide/v0.29.0/full/';  // must match PYODIDE_VERSION
let boot;
let interruptBuffer = null;

async function pyodideBase() {
  try {
    const local = new URL('pyodide/', self.location.href).href;
    const probe = await fetch(local + 'pyodide-lock.json', {cache: 'no-store'});  // GET: some static hosts reject HEAD
    if (probe.ok && (probe.headers.get('content-type') || '').includes('json')) return local;
  } catch {}
  return CDN;
}

async function initialize(id) {
  const phase = (name) => postMessage({id, event: 'phase', phase: name});
  phase('runtime');
  const base = await pyodideBase();
  const {loadPyodide} = await import(/* @vite-ignore */ base + 'pyodide.mjs');
  const py = await loadPyodide({indexURL: base, stdout: () => {}, stderr: () => {}});
  if (interruptBuffer) py.setInterruptBuffer(interruptBuffer);
  phase('packages');
  await py.loadPackage(['sympy','numpy','scipy'],{messageCallback:()=>{},errorCallback:()=>{}});
  phase('kernel');
  const archive = await fetch(new URL(`math-kernel.zip?v=${KERNEL_VERSION}`, self.location.href));
  if (!archive.ok) throw new Error('Mathematical kernel could not be downloaded');
  py.unpackArchive(await archive.arrayBuffer(), 'zip', {extractDir: '/home/pyodide/mathlib'});
  py.runPython(`import sys\nsys.path.insert(0,'/home/pyodide/mathlib')\nfrom browser_bridge import browser_solve`);
  postMessage({event: 'runtime', base: base === CDN ? 'cdn' : 'self-hosted', interruptible: Boolean(interruptBuffer)});
  return py;
}

self.onmessage = async ({data}) => {
  const {id, request, interrupt} = data;
  if (interrupt && !interruptBuffer) interruptBuffer = new Uint8Array(interrupt);
  try {
    boot ||= initialize(id);
    const py = await boot;
    if (interruptBuffer) interruptBuffer[0] = 0;
    postMessage({id, event: 'ready'});
    // Request enters as JSON data, never interpolated into executable Python source.
    py.globals.set('_request_json', JSON.stringify(request));
    py.globals.set('_job_id', id);
    const text = py.runPython(`
import json
from js import postMessage, JSON
from app.progress import reporter
from app.core.symbols import InputError
reporter.set(lambda stage: postMessage(JSON.parse(json.dumps({'id':_job_id,'event':'phase','phase':stage}))))
try:
    _result_text = browser_solve(_request_json)
except InputError as _input_error:
    _result_text = json.dumps({'input_error': str(_input_error)[:300]})
_result_text
`);
    const result = JSON.parse(text);
    if (result.input_error) {
      const message = result.input_error;
      const detail = message.includes('Powers must be numeric')
        ? 'الأس المتغير غير مدعوم بهذه الصيغة في هذا الحقل. راجع القالب والمتغير المطلوب. / Variable exponents are unsupported in this field; check the template and variable.'
        : message.includes('real numeric expression')
        ? 'يحتاج حقل a إلى قيمة عددية حقيقية ثابتة دون متغيرات. / The parameter a must be a constant real numeric expression.'
        : 'تحقق من المدخلات والقالب المختار. / Check the input and selected template. ' + message;
      postMessage({id, event: 'error', status: 422, detail, keep: true});
    } else postMessage({id, event: 'done', result});
  } catch (error) {
    const interrupted = String(error && error.message || error).includes('KeyboardInterrupt');
    if (!interrupted) boot = undefined;  // the runtime itself failed: rebuild it next time
    // Runtime internals belong in diagnostics, never in the student's result panel.
    postMessage({id, event: 'error', status: interrupted ? 408 : 422, keep: interrupted,
      detail: interrupted
        ? 'أُوقف الحساب دون نتيجة. / The computation was stopped without a result.'
        : 'تعذر إتمام الحساب. تحقق من الصيغة ونطاق القالب؛ إذا استمر الخطأ فأعد المحاولة. / Could not complete the calculation. Check the notation and template scope, then retry.'});
  }
};
