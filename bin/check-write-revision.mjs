import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertMessageBodiesPreserved, pruneAll, sessionFileRevision, writeWithBackup } from './lib/session-fix.mjs';

const root = mkdtempSync(join(tmpdir(), 'doctor-revision-'));
const file = join(root, 'session.jsonl');
const user = {type:'message',id:'u',message:{role:'user',content:' 重复\n\t正文 '}};
const assistant = {type:'message',id:'a',parentId:'u',message:{role:'assistant',content:[
  {type:'thinking',thinking:'思考',thinkingSignature:'sig'},
  {type:'text',text:'回答😀'.repeat(18000)},
  {type:'toolCall',id:'call',name:'read',arguments:{}},
  {type:'unknown',thinkingSignature:'非签名',value:'保留'},
]}};
const edit = {type:'context_edit',id:'ed',targetId:'a',replacement:{content:'编辑正文'}};
const rows = [user,assistant,edit,{...user,id:'u2'}, {...user,id:'u2'}, {type:'message',message:{role:'assistant',content:['格式未知']}}];
const lines = entries => entries.map(e=>JSON.stringify(e));
const original = lines(rows).join('\n')+'\n';
try {
  writeFileSync(file, original);
  const reject = mutate => {
    const next = structuredClone(rows);
    mutate(next);
    assert.throws(()=>writeWithBackup(file,lines(next),join(root,'reject')), {code:'MESSAGE_BODY_CHANGE'});
    assert.equal(readFileSync(file,'utf8'), original);
  };
  reject(a=>a.splice(3,1)); // 重复 id、重复文字也必须逐条保留
  reject(a=>a.pop());
  reject(a=>a.reverse());
  reject(a=>a[0].message.content='');
  reject(a=>a[1].message.content[1].text='摘要'); // 后面的覆盖不能掩盖原文损失
  reject(a=>a[1].message.content[0].thinking='截断');
  reject(a=>delete a[1].message.content[3].thinkingSignature);
  reject(a=>a[2].replacement.content='替换');
  reject(a=>a.push({...edit, targetId:'u', replacement:null}));
  reject(a=>a.unshift({...edit, targetId:'u', replacement:null}));
  for (const raw of ['{"message":{"role":"user","content":"原文","content":"另一份"}}',
    '{"message":{"role":"assistant","content":[{"text":"答","text":"最后"}]}}']) {
    assert.throws(()=>assertMessageBodiesPreserved([raw],[JSON.stringify(JSON.parse(raw))]),{code:'MESSAGE_BODY_CHANGE'});
  }
  const batch = [user, assistant, {...user,id:'u2',parentId:'a'}, {...assistant,id:'a2',parentId:'u2'}];
  const text = list => list.map(e=>[e.id,e.message.role,typeof e.message.content === 'string' ? e.message.content : e.message.content.filter(b=>b.type==='text')]);
  const wanted = text(batch);
  let input = lines(batch);
  for (let i=0;i<3;i++) {
    const result = pruneAll(input,input.map(JSON.parse),{keepTurns:0});
    assert.equal(result.stripped,i===0 ? 2 : 0);
    assert.deepEqual(text(result.lines.map(JSON.parse)),wanted);
    input=result.lines;
  }
  const clean = structuredClone(rows);
  delete clean[1].message.content[0].thinkingSignature;
  const {backup} = writeWithBackup(file,lines(clean),join(root,'clean'));
  assert.equal(readFileSync(backup,'utf8'),original);
  for (let i=0;i<3;i++) {
    writeWithBackup(file,lines(clean),join(root,'repeat'+i));
    assert.deepEqual(readFileSync(file,'utf8').trimEnd().split('\n').map(JSON.parse),clean);
  }
  const current = readFileSync(file,'utf8');
  assert.throws(()=>writeWithBackup(file,lines(clean),join(root,'race'),sessionFileRevision(file),()=>{
    appendFileSync(file,'appended\n');
  }),{code:'SESSION_CHANGED'});
  assert.equal(readFileSync(file,'utf8'),current+'appended\n');
  assert.throws(()=>writeWithBackup(file,lines(clean),join(root,'bad-line')),{code:'MESSAGE_BODY_CHANGE'});
} finally {
  rmSync(root,{recursive:true,force:true});
}
console.log('RESULT=PASS');
