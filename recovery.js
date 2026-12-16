const choices = [...document.querySelectorAll('input[name="stop"]')]
const box = document.querySelector('.db')
const lang = document.querySelector('#lang')
const page = new URL(location.href)

function show(row, updateAddress) {
  row.checked = true
  box.dataset.case = row.value
  for (const field of ['counter', 'final', 'detail', 'outcome']) {
    document.getElementById(field).textContent = row.dataset[field]
  }
  document.getElementById('saved').textContent = row.dataset.result

  const target = new URL(lang.href)
  target.search = ''
  target.hash = ''
  if (row.value !== 'split') target.searchParams.set('stop', row.value)
  if (updateAddress || location.hash === '#retry') target.hash = 'retry'
  lang.href = target.href

  if (updateAddress) {
    if (row.value === 'split') page.searchParams.delete('stop')
    else page.searchParams.set('stop', row.value)
    page.hash = 'retry'
    history.replaceState(null, '', page.href)
  }
}

document.querySelector('#retry fieldset').disabled = false
const initial = choices.find(row => row.value === page.searchParams.get('stop'))
show(initial || choices.find(row => row.defaultChecked), false)
for (const row of choices) row.addEventListener('change', () => show(row, true))
