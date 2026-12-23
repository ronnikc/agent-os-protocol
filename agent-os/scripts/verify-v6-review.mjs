// SPDX-License-Identifier: Apache-2.0
// Direct consumers of the built SDK and browser modules. All transports are local doubles.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  ProfileMigrationJournal, restoreWithAdmissionClosed, verifyNoAuthorityOrBalanceRegression,
  checkSchemaCompatibility, validateJourneyContinuity, REQUIRED_JOURNEY_STEP_ORDER,
  reconcileInterruptedRevisionCall,
} from '../../packages/protocol-core/dist/index.js';
import { ConcordiumPllEscrowTransport } from '../../packages/concordium-commerce/dist/index.js';

const authority = {
  spendControlMode: 'browse_only', hardLimitAtomic: '0', spentTotalAtomic: '9',
  activeGrantIds: ['a'], revokedGrantIds: ['b'], unresolvedOrderIds: ['one'], confirmedEffectIds: ['effect1'],
};
const source = { profileId: 'local-1', appVersion: '5.9.0', schemaVersion: 5, legacySettingsPreserved: true,
  authority, counts: { models: 1, projects: 1, grants: 1, approvedSkills: 1, policies: 1, revocations: 1,
    serviceVersions: 1, pendingPurchases: 1, auditEntries: 2 } };
const backup = { source, availableBytes: 100000, destination: 'local-backup' };
function begin() {
  const j = new ProfileMigrationJournal({ migrationId: 'migration', source });
  assert.ok(j.runPreflight(source).ok);
  assert.ok(j.createBackup(backup).ok);
  return j;
}
test('migration requires preflight, backup, write, verified original profile and ordered restart', () => {
  const j = new ProfileMigrationJournal({ migrationId: 'migration', source });
  assert.equal(j.writeMigratedState(backup).ok, false);
  assert.equal(j.createBackup(backup).ok, false);
  assert.equal(j.verifyMigratedState({durableBefore: authority, candidate: source}).ok, false);
  assert.equal(checkSchemaCompatibility({sourceSchemaVersion: 7, targetSchemaVersion: 7}).ok, false);
  assert.throws(() => ProfileMigrationJournal.fromSnapshot({...j.snapshot(), completedSteps: ['verify'], validationOk: true}));
  const ready = begin();
  assert.equal(ready.writeMigratedState({...backup,source:{...source,profileId:'other'}}).ok, false);
  assert.equal(ready.writeMigratedState({...backup,availableBytes:NaN}).ok, false);
  const written = ready.writeMigratedState(backup);
  assert.ok(written.ok);
  for (const change of [{profileId: 'other'}, {counts: {...source.counts, projects: 0}}, {legacySettingsPreserved:false}]) {
    assert.equal(ready.verifyMigratedState({durableBefore:authority,candidate:{...written.value,...change}}).ok, false);
  }
});
test('restart and omitted resolution cannot silently reopen admission', () => {
  const j = begin();
  const candidate = j.writeMigratedState(backup).value;
  assert.ok(j.verifyMigratedState({durableBefore:authority,candidate}).ok);
  const r = ProfileMigrationJournal.fromSnapshot(j.snapshot()).commit({unresolvedOrderIds:[]});
  assert.ok(r.ok && r.value.admissionClosed);
});
test('restore intersects current authority, retaining all denials and pending operations', () => {
  const current = {...authority, activeGrantIds:[]};
  assert.equal(verifyNoAuthorityOrBalanceRegression({durableCurrent:current, candidate:authority}).ok,false);
  const manifest = begin().snapshot().backupManifest;
  const restored = restoreWithAdmissionClosed({backup:source, backupManifest:manifest, durableCurrent:current,durableResolvedOrderIds:[]});
  assert.deepEqual(restored.value.restoredProfile.authority.activeGrantIds,[]);
  for (const altered of [{spendControlMode:'unknown'}, {revokedGrantIds:[]}, {unresolvedOrderIds:[]}]) {
    assert.equal(verifyNoAuthorityOrBalanceRegression({durableCurrent:authority,candidate:{...authority,...altered}}).ok,false);
  }
});
test('journey links must agree with the public references and actual evidence tier', () => {
  const r = { correlationId:'clean-1',profileKind:'clean',w15EngineeringIndependent:true,settlementEvidenceKind:'simulated' };
  let previousDigestSha256;
  r.transitions = REQUIRED_JOURNEY_STEP_ORDER.map((step,i) => {
    const digestSha256 = (i+1).toString(16).padStart(64,'0');
    const refId = step === 'jobDigest' ? digestSha256 : step+'-1';
    r[step === 'jobDigest' ? step : step+'Ref'] = refId;
    const link = {step,refId,digestSha256,previousDigestSha256,permissionMode:'local_only',
      recordedAt:'2026-12-20T00:00:00.000Z',evidenceLevel:['purchase','disposition'].includes(step)?'simulated':'engineering_verified'};
    previousDigestSha256 = digestSha256;
    return link;
  });
  assert.ok(validateJourneyContinuity(r).ok);
  for(const edit of [
    x=>x.transitions.push(x.transitions.at(-1)),x=>x.transitions[0].previousDigestSha256='1'.repeat(64),
    x=>x.settlementEvidenceKind='testnet_verified',x=>x.serviceRef='other',x=>x.grantRef='',
    x=>x.transitions[1].evidenceLevel='unknown',x=>x.transitions[2].recordedAt='invalid',
    x=>x.transitions[3].permissionMode='',x=>x.transitions[0].note='private free text',
    x=>x.privateMessage='private free text',x=>x.w15EngineeringIndependent=false,
  ]) {
    const updated = structuredClone(r); edit(updated);
    assert.equal(validateJourneyContinuity(updated).ok,false,String(edit));
  }
});
test('resume binds the original call, revision, digest and effect on every replay', () => {
  const call = {callId:'id', originalRevisionId:'A', activeRevisionAtStart:'A', originalInputDigest:'1'.repeat(64),
    status:'interrupted', effectIds:[]};
  const state = {activeRevisionId:'B', executedEffectCount:0, calls:new Map([['id',call]])};
  const input = {state,callId:'id', expectedOriginalDigest:call.originalInputDigest, resultDigest:'2'.repeat(64),effectId:'effect'};
  assert.ok(reconcileInterruptedRevisionCall(input).ok);
  assert.equal(reconcileInterruptedRevisionCall({...input,effectId:'other',restoreOriginalRevisionActive:true}).ok,false);
  assert.equal(state.activeRevisionId,'B');
  state.calls.set('other',{...call,callId:'other',status:'interrupted',effectIds:[]});
  assert.equal(reconcileInterruptedRevisionCall({...input,callId:'other'}).ok,false);
  assert.equal(state.executedEffectCount,1);
});
test('node PLL locks check asset and activation before submission, read finality and refuse duplicate locks',async()=>{
  let submissions=0, releases=0, observed;
  const rpc={ submitPllLock:async()=>{submissions++;return {txHash:'1'.repeat(64),blockHeight:1,finalized:true};},
    queryPllLockFinality:async()=>({finalized:true,blockHeight:3,commitmentHex:observed}),
    submitPllRelease:async()=>{releases++;return {txHash:'2'.repeat(64)};} };
  const transport=new ConcordiumPllEscrowTransport(rpc);
  const c={escrowId:'v6-qa',network:'ccd:testnet',buyerAddress:'4'+'a'.repeat(49),sellerAddress:'3'+'B'.repeat(49),
    assetKind:'PLT',tokenId:'EURR',amount:'100',verifierContractSha256:'a'.repeat(64),buyerDecisionReceiptDigest:'b'.repeat(64),
    arbitrators:['4'+'A'.repeat(49),'4'+'B'.repeat(49)],arbitratorQuorumM:2,expiresAtUnix:1900000000};
  const lock = change=>transport.prepareLock({commitmentInput:{...c,...change}});
  await assert.rejects(lock({assetKind:'CCD',tokenId:undefined}),/UNSUPPORTED_ESCROW_ASSET/);
  await assert.rejects(lock({network:'ccd:mainnet'}),/PLL_MAINNET_NOT_YET_ACTIVE/);
  assert.equal(submissions,0);
  const [one,two]=await Promise.allSettled([lock({}),lock({})]);
  assert.equal(one.status,'fulfilled',String(one.reason));
  assert.equal(two.status,'rejected');
  assert.equal(submissions,1);
  assert.equal(one.value.state,'prepared');
  assert.equal((await transport.verifyLockFinality(c.escrowId)).finalized,false);
  observed=one.value.commitment.commitmentHex;
  assert.equal((await transport.verifyLockFinality(c.escrowId)).finalized,true);
  const verdict = {escrowId:c.escrowId,commitmentHex:observed,verifierContractSha256:c.verifierContractSha256,
    verdict:{passed:true,verdictId:'verdict-qa',artifactSha256:'c'.repeat(64),executedAt:'2026-12-20T00:00:00Z'}};
  assert.equal((await transport.releaseWithVerdict({...verdict,verifierContractSha256:'d'.repeat(64)})).ok,false);
  assert.equal((await transport.releaseWithVerdict(verdict)).code,'PLL_SETTLEMENT_UNCONFIRMED');
  assert.equal((await transport.releaseWithVerdict(verdict)).code,'PLL_SETTLEMENT_ALREADY_SUBMITTED');
  assert.equal(releases,1);
});

const website = filename => readFileSync(new URL('../../apps/website/shared/' + filename, import.meta.url), 'utf8');
const moduleUrl = js => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
const account = '4' + 'A'.repeat(49);
const other = '3' + 'B'.repeat(49);
const testChain = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

// Stub only external CDN imports. Keep the SDK's three-argument constructor, first-account
// convention, typed messages and separate sponsored transaction method.
async function mobileHarness(t) {
  const session = { topic: 'active-qa', expiry: Date.now()/1000+600,
    namespaces: {ccd: {accounts: ['ccd:mainnet:'+other, 'ccd:testnet:'+account],
      methods:['sign_message','sign_and_send_transaction','sign_and_send_sponsored_transaction']}} };
  const events = {};
  const wcRequests = [];
  let nextRequestBehavior = null;
  const client = {
    session: {getAll: () => [session]},
    on(name, callback) { events[name] = callback; },
    request: (...args) => {
      if (args.length === 1 && args[0] && typeof args[0] === 'object' && 'request' in args[0]) {
        wcRequests.push(args[0]);
        if (nextRequestBehavior) return nextRequestBehavior(args[0]);
        return Promise.resolve({ hash: 'a'.repeat(64) });
      }
      const [topic, chain, sender, message] = args;
      return { topic, chain, sender, message };
    },
  };
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
    delete globalThis.__v6Client;
    delete globalThis.window;
  });
  globalThis.window = {location: {origin: 'https://offline.invalid'}};
  globalThis.__v6Client = client;
  globalThis.fetch = async url => {
    assert.equal(url, '/api/public-config.json');
    return Response.json({walletConnectProjectId: 'local-test'});
  };
  const relay = moduleUrl('export const SignClient = {init: async () => globalThis.__v6Client};');
  const sdk = moduleUrl('export const stringMessage = value => ({type:"StringMessage",value});' +
    'export class WalletConnectConnection {' +
    'constructor(connector,chain,session){Object.assign(this,{connector,chain,session})}' +
    'signMessage(account,msg){if(msg.type!=="StringMessage" || this.session.namespaces.ccd.accounts[0]!==this.chain+":"+account) throw Error("invalid SDK arguments");return this.connector.client.request(this.session.topic,this.chain,account,msg.value)}' +
    'signAndSendTransaction(){throw new TypeError("E is not a function")}' +
    'signAndSendSponsoredTransaction(sender,tx){return this.connector.client.request(this.session.topic,this.chain,sender.address,tx)} }');
  const url = moduleUrl(website('concordium-mobile-wc.js')
    .replace('*/ WC_SIGN_CLIENT_URL)', '*/ "'+relay+'")')
    .replace('*/ CCD_CONNECTORS_URL)', '*/ "'+sdk+'")') + '\n// ' + t.name);
  const shared = name => import(moduleUrl(website(name).replace(/'\.\/concordium-mobile-wc\.js[^']*'/,JSON.stringify(url))));
  return { api:await import(url), events, session, shared, wcRequests, setRequestBehavior: fn => { nextRequestBehavior = fn; } };
}

test('WalletConnect uses the selected network, account, expiry and typed SDK methods', async t => {
  const {api,session,events,shared,wcRequests,setRequestBehavior} = await mobileHarness(t);
  await assert.rejects(api.resolveConcordiumProvider({network:'ccd:unknown'}),/Unsupported/);
  const provider = await api.resolveConcordiumProvider({network:testChain,interactive:false});
  assert.equal(provider.account,account);
  assert.deepEqual(await provider.signMessage(account,'challenge'),{
    topic:session.topic, chain:'ccd:testnet', sender:account, message:'challenge',
  });
  const txHash = await provider.sendTransaction(account, 3, {
    amount: { toJSON: () => '10000000' },
    toAddress: { toJSON: () => other },
  });
  assert.equal(txHash, 'a'.repeat(64));
  assert.deepEqual(wcRequests.at(-1), {
    topic: session.topic,
    chainId: 'ccd:testnet',
    request: {
      method: 'sign_and_send_transaction',
      params: {
        type: 'transfer',
        sender: account,
        payload: JSON.stringify({ amount: '10000000', toAddress: other }),
        schema: null,
      },
    },
  });
  await provider.sendTransaction(account, 22, {
    amount: { toJSON: () => '10000000' },
    toAddress: { toJSON: () => other },
    memo: { toJSON: () => '00046d656d6f' },
  });
  assert.deepEqual(wcRequests.at(-1).request.params, {
    type: 'transferWithMemo',
    sender: account,
    payload: JSON.stringify({ amount: '10000000', toAddress: other, memo: '00046d656d6f' }),
    schema: null,
  });
  assert.equal(
    api.serializeConcordiumWcPayload({
      n: 123456789012345678901234567890n,
      buf: { type: 'Buffer', data: [0xde, 0xad, 0xbe, 0xef] },
      u8: new Uint8Array([0x0a, 0xff]),
      addr: { __type: 'ccd_contract_address', index: 10082n, subindex: 0n },
      drop: undefined,
      arr: [1, undefined, 'x'],
    }),
    '{"n":123456789012345678901234567890,"buf":"deadbeef","u8":"0aff","addr":{"index":10082,"subindex":0},"arr":[1,null,"x"]}',
  );
  setRequestBehavior(() => Promise.reject({ code: 500, message: 'rejected' }));
  await assert.rejects(
    provider.sendTransaction(account, 3, { amount: { toJSON: () => '1' }, toAddress: { toJSON: () => other } }),
    /transaction rejected in wallet/,
  );
  setRequestBehavior(null);
  await assert.rejects(provider.sendTransaction(other,3,'payload'),/account/);
  const adapter = api.getActiveConcordiumMobileConnector(testChain,account);
  assert.equal((await adapter.signAndSendSponsoredTransaction({address:account},'test')).sender,account);
  session.namespaces.ccd.methods = ['sign_message'];
  await assert.rejects(provider.sendTransaction(account,3,'payload'),/permission/);
  const pay = await shared('x402-wallet-pay.js');
  assert.match(pay.buildExplorerTxUrl(testChain,'test'),/testnet/);
  assert.throws(()=>pay.decimalToAtomicBigInt('0.0000001',6));
  assert.equal(pay.decimalToAtomicBigInt('1.0000010',6),1000001n);
  session.expiry = 1;
  assert.equal(await api.restoreConcordiumMobileSession(testChain),null);
  await assert.rejects(provider.signMessage(account,'expired'),/session/);
  session.expiry = Date.now()/1000+600;
  events.session_delete({topic:session.topic});
  await assert.rejects(provider.signMessage(account,'stale'),/session/);
  assert.equal(await api.restoreConcordiumMobileSession(testChain),null);
});

test('extension rejection, silent probing and wrong chain never fall back to the saved address', async t => {
  const {api} = await mobileHarness(t);
  let connects = 0;
  window.concordium = {connect:async()=>{connects++;return null;}};
  assert.equal(await api.resolveConcordiumProvider({interactive:false,preferredAccount:account}),null);
  assert.equal(connects,0);
  await assert.rejects(api.resolveConcordiumProvider({preferredAccount:account}),/cancelled/);
  window.concordium = {connect:async()=>account,getSelectedChain:async()=> 'ccd:mainnet'};
  await assert.rejects(api.resolveConcordiumProvider({network:'ccd:testnet'}),/testnet/);
});

test('Marketplace restores mobile signing after reload for both seller and Lobby', async t => {
  const {shared} = await mobileHarness(t);
  const auth = await shared('wallet-session.js');
  const original = globalThis.fetch;
  const verified = [];
  globalThis.fetch = async (url, opts) => {
    if (url.startsWith('/')) return original(url);
    if (url.endsWith('/challenge')) return Response.json({ok:true,challenge:'one-time',challengeId:'id',challenge_id:'id'});
    assert.match(url,/\/verify(-wallet)?$/);
    const {signature} = JSON.parse(opts.body);
    assert.deepEqual(signature,{topic:'active-qa',chain:'ccd:mainnet',sender:other,message:'one-time'});
    verified.push(url);
    return Response.json({ok:true,token:'qa',session_token:'qa',expires_at:'2099-01-01T00:00:00.000Z'});
  };
  const input = {account:other, lobbyOrigin:'https://offline.invalid', lobbyId:'local', forceRefresh:true};
  await auth.ensureLobbySessionToken(input);
  await auth.ensureSellerAuthToken(input);
  assert.equal(verified.length,2);
});

test('default verified updater needs a trusted key before checking a feed', async () => {
  const {checkForVerifiedDesktopUpdate} = await import('../../packages/protocol-core/dist/index.js');
  let requests = 0;
  const fetchFn = async () => {
    requests++;
    return Response.json({version:'6.0.0',notes:'fixture',platforms:{
      'windows-x86_64':{url:'https://example.invalid/update',sha256:'a'.repeat(64)},
    }});
  };
  const opts = {currentVersion:'5.9.0',platformKey:'windows-x86_64',fetchFn};
  const res = await checkForVerifiedDesktopUpdate(opts);
  assert.equal(res.ok,false);
  assert.equal(requests,0);
  assert.equal(res.updateAvailable,false);
  assert.equal(res.downloadUrl,undefined);
  const metadata = await checkForVerifiedDesktopUpdate({...opts,requireSignature:false});
  assert.equal(metadata.latestVersion,'6.0.0');
  assert.equal(metadata.updateAvailable,false);
  assert.equal(metadata.downloadUrl,undefined);
  assert.equal(metadata.releaseNotes,undefined);
});
