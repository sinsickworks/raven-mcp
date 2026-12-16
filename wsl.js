const options=[...document.querySelectorAll('.pick button')]
if(location.hash==='#replay') document.querySelector('#lang').hash=location.hash
const counts=document.querySelectorAll('.answers strong')
const mode=document.querySelector('#mode')
const caption=document.querySelector('#interpret')
const reason=document.querySelector('#why')
for(const option of options) option.addEventListener('click',()=>{
  const {row,state,caption:description}=option.dataset
  const fields=row.split(' ')
  mode.textContent=state
  mode.classList.toggle('final',fields[4]==='PASS')
  reason.textContent=fields[5]
  caption.textContent=description
  counts.forEach((value,index)=>{value.textContent=fields[index]})
  options.forEach(button=>button.setAttribute('aria-pressed',String(button===option)))
})
