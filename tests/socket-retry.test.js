import test from 'node:test';
import assert from 'node:assert/strict';
import {disconnectInfo,retryDelay} from '../socket-retry.js';

test('a short network outage cannot enter a five-minute wait after six failures',()=>{
  for(const code of [408,428]){
    let elapsed=0,attempt=0;
    while(elapsed<10*60000){
      const delay=retryDelay({code},++attempt,elapsed,0);
      assert.ok(delay>0&&delay<=30000);
      if(attempt>=3)assert.ok(delay>=28000);
      elapsed+=delay;
    }
    assert.ok(attempt>15&&attempt<26);
    assert.ok(retryDelay({code},attempt,elapsed,0)>=60000);
    assert.ok(retryDelay({code},attempt,16*60000,0)>=300000);
  }
});

test('logout stops retries and repeated rejections retain their cooldown',()=>{
  assert.equal(retryDelay({code:401},1,0,0),null);
  assert.ok(retryDelay({code:405},1,0,1)>=15000);
  const cooldown=retryDelay({code:405},3,40000,3);
  assert.ok(cooldown>=30*60000&&cooldown<60*60000);
  for(const code of [403,429,440])assert.ok(retryDelay({code},5,80000,0)>=300000);
});

test('network diagnostics distinguish heartbeat, DNS and resets without private error data',()=>{
  const failure={output:{statusCode:408},message:'Connection was lost'};
  assert.equal(disconnectInfo(failure).reason,'heartbeat');
  for(const code of ['ECONNRESET','ENOTFOUND','EAI_AGAIN','ETIMEDOUT']){
    const e={...failure,data:{code,url:'private'},message:'sensitive address'};
    assert.deepEqual(disconnectInfo(e),{code:408,reason:code});
  }
  assert.deepEqual(disconnectInfo({code:'private',message:'sensitive',output:{statusCode:'x'}}),
    {code:null,reason:'unspecified'});
  assert.equal(disconnectInfo({message:'Connection Terminated by Server'}).reason,'server-close');
});
