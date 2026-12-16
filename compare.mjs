import { scenario } from './test/helpers/view.js'
import { judge } from './src/judge.js'

const s = scenario().session(1, 'inbox').send(2)
function report() {
  const d = judge(s.view(), { id: 'seoul#2' }).deliveries[0]
  console.log(d.status, d.verdict)
}

report()
s.arrived(2).session(2, 'start')
report()
s.checkpoint(2, { unread: [2] })
report()
s.session(2, 'end').session(3, 'start').read(2, 3)
report()
s.applied(2, 3)
report()
