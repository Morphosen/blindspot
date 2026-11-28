import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {prepareCohort} from '../extension/cohort-import.js';
// Usage: node tools/prepare-cohort.mjs config.json new-output-directory
const [configPath,outPath]=process.argv.slice(2);
if(!configPath||!outPath)throw Error('用法: node tools/prepare-cohort.mjs config.json new-output-directory');
const config=JSON.parse(await readFile(configPath,'utf8'));
if(config.authorized!==true||!Array.isArray(config.files)||config.files.length<1||config.files.length>100)throw Error('需要明确授权与输入文件列表');
const files=[];for(const path of config.files)files.push(JSON.parse(await readFile(resolve(path),'utf8')));
const result=prepareCohort(files,config);
await mkdir(outPath); // refuse overwrite
for(const [i,batch] of result.batches.entries())await writeFile(join(outPath,`batch-${String(i+1).padStart(3,'0')}.json`),JSON.stringify(batch,null,2));
await writeFile(join(outPath,'cohort-info.json'),JSON.stringify({userIds:result.userIds,selfIncluded:result.selfIncluded,note:result.note},null,2));
console.log('已生成',result.batches.length,'个独立导入批次；选择友邻 ID:',result.userIds.join(','));
