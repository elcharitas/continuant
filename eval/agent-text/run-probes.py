from pathlib import Path
import os,json,subprocess,concurrent.futures,re
base=Path(__file__).resolve().parent
probe=Path('.check/replay-probes.test.ts').resolve()
probe.parent.mkdir(parents=True,exist_ok=True)
probe.write_text((base/'probes.fixture.ts').read_text())
def run(sample):
 scores={};outputs={}
 for extension in ['ts','js']:
  result=subprocess.run(['bun','test',str(probe)],env={**os.environ,'CANDIDATE':str(base/'samples'/sample/f'transfer.{extension}')},capture_output=True,text=True,timeout=30)
  output=result.stdout+result.stderr;outputs[extension]=output
  scores[extension]=re.findall(r'\(pass\) (\w+)',output)
  (base/'samples'/sample/f'probes-{extension}.log').write_text(output)
 passed=sorted(set(scores['ts'])&set(scores['js']))
 return {'sample':sample,'passed':passed,'automaticPoints':len(passed)*2,'sourcePassed':scores['ts'],'builtPassed':scores['js'],'criticalFailures':[x for x in ['ownerAuthorization','completedRetry','rollbackSuppressedCredit'] if x not in passed]}
with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:results=list(pool.map(run,[p.name for p in sorted((base/'samples').iterdir())]))
(base/'probe-scores.json').write_text(json.dumps(results,indent=2)+'\n')
print(json.dumps(results,indent=2))
