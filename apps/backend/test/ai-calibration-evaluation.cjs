// Offline, dated leave-out evaluation. Optional JSON rows: {id, full, shortlist, setter?}.
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (mod, file) => mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: {target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop:true}
}).outputText, file);
const {calibrationExamples} = require('../src/ai/codeforces-calibration.ts');
const {shortlistCalibration} = require('../src/ai/ai-difficulty.ts');

function titleKey(title) {
  return title.toLowerCase().normalize('NFKC').replace(/\b(?:easy|hard|medium|version|edition)\b/g, '').replace(/[^\p{L}\p{N}]+/gu,'');
}
function family(row) {
  return row.id.replace(/([A-Z])\d+$/, '$1');
}
function cohorts() {
  const latest = new Map();
  for (const row of calibrationExamples)
    if (!latest.has(row.rating) || latest.get(row.rating).contestDateUTC < row.contestDateUTC)
      latest.set(row.rating,row);
  const heldOut = [...latest.values()];
  const families = new Set(heldOut.map(family));
  const titles = new Set(heldOut.map(row=>titleKey(row.title)));
  return heldOut.map(target=>{
    const full = calibrationExamples.filter(row=>row.contestDateUTC < target.contestDateUTC &&
      !families.has(family(row)) && !titles.has(titleKey(row.title)));
    const shortlist = shortlistCalibration([target.title, ...target.tags].join(' '), full);
    return {target,full,shortlist};
  });
}
const mean = values => values.reduce((sum,value)=>sum+value,0)/values.length;
const valid = value => Number.isInteger(value) && value>=800 && value<=4000 && value%100===0;
function evaluate(records) {
  const cases = cohorts();
  const relevant = (anchor,target) => anchor.rating === target.rating && anchor.tags.some(tag=>target.tags.includes(tag));
  const recall = cases.map(({target,full,shortlist})=>{
    const eligible = full.filter(row=>relevant(row,target));
    return {id:target.id, date:target.contestDateUTC, band:target.rating, eligible:eligible.length,
      retrieved: shortlist.filter(row=>relevant(row,target)).length};
  });
  const denominator = recall.reduce((sum,row)=>sum+row.eligible,0);
  const result = {version:1, heldOut:cases.length, mode: 'retrieval recall only; no model rating or setter agreement measured',
    retrievalDefinition:'Share of all earlier same-band anchors sharing at least one tag retained in the shortlist',
    recall:recall.reduce((sum,row)=>sum+row.retrieved,0)/denominator, byTarget:recall};
  if (records === undefined) return result;
  if (!Array.isArray(records) || records.length !== cases.length) throw new Error('Expected one prediction pair per held-out row.');
  const paired = new Map(records.map(row=>[row.id,row]));
  result.mode = 'recorded estimates against dated official ratings; no provider called';
  result.estimates = {};
  for (const method of ['full','shortlist']) {
    const errors = [], bands = {}, agreement=[];
    for (const {target} of cases) {
      const row = paired.get(target.id);
      if (!row || !valid(row[method]) || (row.setter !== undefined && !valid(row.setter))) throw new Error('Invalid estimate for '+target.id);
      const error = row[method]-target.rating;
      errors.push(Math.abs(error));
      (bands[target.rating] ||= []).push(error);
      if (row.setter !== undefined) agreement.push(row.setter===row[method] ? 1 : 0);
    }
    errors.sort((a,b)=>a-b);
    const mid = Math.floor(errors.length/2);
    result.estimates[method] = {meanAbsoluteError:mean(errors), medianAbsoluteError:(errors[mid]+errors[(errors.length-1)>>1])/2,
      perBandBias:Object.fromEntries(Object.entries(bands).map(([band,values])=>[band,mean(values)])),
      setterExactAgreement:agreement.length ? mean(agreement) : null};
  }
  return result;
}
module.exports = {cohorts,evaluate};
if (require.main === module) {
  const [arg] = process.argv.slice(2);
  if (arg === '--cohorts') {
    console.log(JSON.stringify(cohorts().map(({target,full,shortlist})=>({id:target.id,date:target.contestDateUTC,
      full:full.map(row=>row.id),shortlist:shortlist.map(row=>row.id)}))));
  } else {
    console.log(JSON.stringify(evaluate(arg ? JSON.parse(fs.readFileSync(arg,'utf8')) : undefined),null,2));
  }
}
