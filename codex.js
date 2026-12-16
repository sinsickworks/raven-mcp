const ko = document.documentElement.lang === 'ko'
if(location.hash==='#fixture') document.querySelector('#lang').hash=location.hash
const t = (en,kr) => ko ? kr : en
const notes = [
  t('The server rejected the request. The agent has read the task.', '서버가 요청을 거부했습니다. 에이전트가 과제를 읽은 상태입니다.'),
  t('The header reached the server. Raven is still waiting for the agent to report an outcome.', '서버에 헤더가 도착했습니다. Raven은 에이전트의 처리 보고를 기다립니다.'),
  t('The agent reported the work. The HTTP result comes from the preceding check.', '에이전트가 처리를 보고했습니다. HTTP 응답은 바로 앞 단계에서 확인한 결과입니다.')
]
const get = id => document.getElementById(id)
const buttons = [...document.querySelectorAll('.pick button')]
buttons.forEach((button,index) => button.addEventListener('click', () => {
  buttons.forEach((b,i) => b.setAttribute('aria-pressed', String(i === index)))
  get('flag').textContent = index === 0 ? t('No version header', '버전 헤더 없음') : 'X-Api-Version: 2'
  get('http').textContent = index === 0 ? '422' : '204'
  get('judge').textContent = index === 2 ? 'PASS' : 'PENDING'
  get('http').classList.toggle('pass', index > 0)
  get('judge').classList.toggle('pass', index > 1)
  get('interpret').textContent = notes[index]
}))
