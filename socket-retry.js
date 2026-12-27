// A Baileys 408 can be a missed heartbeat or any of several OS errors.
// Never log the raw exception: it may contain a URL, routing data or a JID.
const networkCodes=new Set([
  'ENOTFOUND','EAI_AGAIN','ECONNRESET','ECONNREFUSED','EPIPE','ECONNABORTED',
  'ETIMEDOUT','ENETUNREACH','EHOSTUNREACH','ENETDOWN','EHOSTDOWN','EPROTO',
  'ERR_TLS_CERT_ALTNAME_INVALID','CERT_HAS_EXPIRED','UNABLE_TO_VERIFY_LEAF_SIGNATURE'
]);
export function disconnectInfo(error){
  const status=error?.output?.statusCode;
  const code=Number.isInteger(status)&&status>=100&&status<=999?status:null;
  const osCode=[error?.data?.code,error?.cause?.code,error?.code].find(c=>networkCodes.has(c));
  let reason=osCode;
  if(!reason){
    const message=typeof error?.message==='string'?error.message:'';
    if(message==='Connection was lost')reason='heartbeat';
    else if(message==='Connection Terminated by Server')reason='server-close';
    else if(message==='Connection Terminated')reason='socket-close';
    else if(/timed out|timeout/i.test(message))reason='timeout';
    else if(message.startsWith('WebSocket Error'))reason='websocket';
    else if(message.startsWith('Stream Errored'))reason='stream';
    else if(message==='Connection Failure')reason='server-rejection';
    else reason='unspecified';
  }
  return {code,reason};
}

const normal=[3000,10000,30000,60000,120000,300000];
const rejected=[15000,30000,60000,120000,300000,600000];
export function retryDelay({code,reason},attempt,elapsed,consecutive405){
  if(code===401)return null;
  if(code===405&&consecutive405>=3)return (30+Math.floor(Math.random()*30))*60000;
  const jitter=Math.floor(Math.random()*2000);
  if(code===408||code===428||(!code&&networkCodes.has(reason))){
    // Use elapsed time, not retry count: fast failures during a brief network
    // incident must not push us into a five-minute sleep. Jitter inside the cap.
    if(elapsed>=15*60000)return 300000+jitter;
    if(elapsed>=12*60000)return 120000+jitter;
    if(elapsed>=10*60000)return 60000+jitter;
    return attempt<=2?normal[attempt-1]+jitter:30000-jitter;
  }
  const steps=[403,405,429,440].includes(code)?rejected:normal;
  return steps[Math.min(attempt-1,steps.length-1)]+jitter;
}
