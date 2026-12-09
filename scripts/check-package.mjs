import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
const file = process.argv[2]
const expected = ['README.md','child.mjs','wake.mjs','bindings.mjs','skill.mjs','SKILL.md','trace.mjs','session_read.mjs','session_control.mjs','session_wait.mjs','model_selection.mjs','updates.mjs','AGENT.md','package.json','cordis.patch.yml','index.mjs','paths.mjs','queue.mjs','native_client.mjs','mcp_stdio.mjs']
const tar = (...args) => execFileSync('tar', args, {encoding:'utf8'})
const files = tar('-tzf',file).trim().split(/\r?\n/).sort()
assert.deepEqual(files,expected.map(x=>'package/'+x).sort())
const pkg = JSON.parse(tar('-xOf',file,'package/package.json'))
assert.equal(pkg.name,'harness-dsh-native')
assert.equal(pkg.dsh.bundle.patch,'./cordis.patch.yml')
assert.equal(pkg.version,JSON.parse(readFileSync('package.json')).version)
for(const name of files){
  const content=tar('-xOf',file,name)
  assert.equal(content.replace(/\r\n/g,'\n'),readFileSync(name.slice(8),'utf8').replace(/\r\n/g,'\n'),name)
}
console.log('Verified package contents:',pkg.name,pkg.version)
