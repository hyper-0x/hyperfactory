// A small service around the Paperclip connection, to be killed from outside.
import { createPaperclip } from '../../src/paperclip/paperclip.ts';
import { openStore } from '../../src/store/store.ts';

const dataDir = process.argv[2]!;
const paperclip = createPaperclip({ dataDir, engine: { subscribe: () => () => {} } as never, store: openStore(':memory:') });
paperclip.subscribe(() => {
  if (paperclip.status().state === 'on') console.log('on');
});
process.on('SIGTERM', () => void paperclip.stop().then(() => process.exit(0)));
paperclip.boot('http://127.0.0.1:1');
paperclip.on();
setInterval(() => {}, 1000);
