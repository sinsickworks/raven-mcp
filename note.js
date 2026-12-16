import { judge } from './judge.js'
const panel = document.querySelector('#compare')
if(location.hash==='#compare') document.querySelector('#lang').hash=location.hash
const toggle = document.querySelector('#toggle')
const result = document.querySelector('#result')
const id='seoul#2'
async function compare(){
 const source=await fetch('./trace.json')
 if(!source.ok) return
 const records=(await source.json()).filter(e=>e.n<=18)
 if(!records.some(e=>e.n===18&&e.kind==='peer-checkpoint')) return
 function calculate(){
  const view={
   self:{label:'seoul'},peers:new Map([['busan',{label:'busan'}]]),
   links:new Map([['busan',{gen:1,state:'open'}]]),
   changes:new Map([[id,{id,peer:'busan',dir:'out',seq:2,kind:'task'}]]),
   evidence:records.filter(e=>toggle.checked||e.n!==18)
  }
  const d=judge(view,{id}).deliveries[0]
  result.textContent=d.status.toUpperCase()+'\n'+d.verdict
  result.dataset.status=d.status
 }
 calculate()
 toggle.addEventListener('change',calculate)
 panel.hidden=false
 // Fragment navigation may have finished while the async comparison was hidden.
 if(location.hash==='#compare') panel.scrollIntoView({block:'start'})
}
compare().catch(()=>{ panel.hidden=true })
