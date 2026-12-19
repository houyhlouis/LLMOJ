// Older recorded commands specify this secondary reporter explicitly. Keep their human reporter
// and this output-free entry point working with the shared stream observer.
import { Transform } from 'node:stream';
import { isMainThread } from 'node:worker_threads';
import fs from 'node:fs';
import observer from './node-test-preload.cjs';

export const { captureNodeEvents } = observer;
export default class extends Transform {
  constructor() {
    super({ objectMode: true, transform(_event, _encoding, done) { done(); } });
    const { LLMOJ_NODE_TEST_PARENT: parent, LLMOJ_NODE_TEST_EVENTS: file } = process.env;
    const owner = parent === 'systemd' ? process.env.SYSTEMD_EXEC_PID === String(process.pid) : parent === String(process.ppid);
    if (file && owner && isMainThread && fs.existsSync(file)) this.once('pipe', observer.claimSource);
  }
}
