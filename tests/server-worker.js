// 동시성 테스트용: 같은 SQLite 파일을 쓰는 별도 서버 프로세스.
// 인자: [DB 파일 경로, JWT 비밀키]. 준비되면 부모에게 포트를 보내고, 'stop' 메시지를 받으면 종료합니다.
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';

const [dbPath, secret] = process.argv.slice(2);
const db = openDb(dbPath);
const server = createApp({ db, secret }).listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));

process.on('message', m => {
  if (m === 'stop') server.close(() => { db.close(); process.exit(0); });
});
