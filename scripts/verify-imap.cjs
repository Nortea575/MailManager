const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, readFile, rmdir, unlink } = require('node:fs/promises');
const { createServer: createPlainServer } = require('node:net');
const { tmpdir } = require('node:os');
const { resolve } = require('node:path');
const { buffer } = require('node:stream/consumers');
const tls = require('node:tls');
const { simpleParser } = require('mailparser');
const { SMTPServer } = require('smtp-server');

const host = '127.0.0.1';
const sender = 'sender@example.test';
const recipient = 'to@example.test';
const blockedRecipient = 'blocked@example.test';
const attachmentName = '样本.bin';
const attachment = Buffer.from([0, 128, 255, 7]);
const attachmentHeader = Buffer.from(
  "Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename*=utf-8''%E6%A0%B7%E6%9C%AC.bin\r\n"
  + 'Content-Transfer-Encoding: base64\r\n\r\n',
);
const references = Buffer.from('References: <root@example.test>\r\n <parent@example.test>\r\n\r\n');
const plainHeader = Buffer.from('Content-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n');
const htmlHeader = Buffer.from('Content-Type: text/html; charset=utf-8\r\n\r\n');
const html = Buffer.from('<p>本机邮件正文</p>');
const plainStructure = '("TEXT" "PLAIN" ("CHARSET" "ISO-8859-1") NIL NIL "QUOTED-PRINTABLE" 6 1 NIL NIL NIL)';
const htmlStructure = '("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "8BIT" ' + html.length + ' 1 NIL NIL NIL)';
const attachmentStructure = '("APPLICATION" "OCTET-STREAM" NIL NIL NIL "BASE64" 8 NIL'
  + ' ("ATTACHMENT" ("FILENAME*" "utf-8\'\'%E6%A0%B7%E6%9C%AC.bin")) NIL)';
const mixedStructure = '((' + plainStructure + htmlStructure + ' "ALTERNATIVE" NIL NIL NIL)'
  + attachmentStructure + ' "MIXED" NIL NIL NIL)';
const historySubject = 'Historical project milestone';
const historySender = 'historian@example.test';
const styledWebAddress = 'https://mail.example.test/open?token=x%2By&mode=mail#details';
const day = 86_400_000;

function fixtureMessages(subject, now) {
  return [
    { uid: 9, date: new Date(now - 3_600_000), subject, structure: mixedStructure, flags: '',
      parts: { '1.1': Buffer.from('caf=E9'), '1.1.MIME': plainHeader, '1.2': html,
        '1.2.MIME': htmlHeader, 2: Buffer.from(attachment.toString('base64')), '2.MIME': attachmentHeader } },
    { uid: 10, date: new Date(now - 7_200_000), subject: '纯 HTML 邮件', structure: htmlStructure, flags: '\\Seen',
      parts: { TEXT: html, HEADER: htmlHeader } },
    { uid: 12, date: new Date(now - 14_400_000), subject: '截止时间之前的邮件', structure: htmlStructure, flags: '',
      parts: { TEXT: html, HEADER: htmlHeader } },
  ];
}

function fixtureFolder(uidValidity, attributes, messages = [], rights = 'lrswite') {
  return { uidValidity, attributes, messages, rights, nextUid: Math.max(0, ...messages.map(message => message.uid)) + 1 };
}

function folderLayout(subject, now, archive) {
  const inbox = fixtureMessages(subject, now);
  const sample = inbox[1];
  const folders = new Map([
    ['INBOX', fixtureFolder(73, [], inbox)],
    ['Projects', fixtureFolder(75, [], [
      { ...sample, uid: 9, date: new Date(now - 90 * day), subject: historySubject, sender: historySender },
      { ...sample, uid: 10, date: new Date(now - 2 * day), subject: 'Recent project update', flags: '' },
    ])],
    ['Spam', fixtureFolder(76, ['\\Junk'], [{ ...sample, subject: historySubject }])],
    ['Trash', fixtureFolder(77, ['\\Trash'], [{ ...sample, subject: historySubject }])],
    ['All Mail', fixtureFolder(78, ['\\All'], [{ ...sample, subject: historySubject }])],
    ['Shared', fixtureFolder(79, [], [{ ...sample, subject: 'Shared project' }], 'lr')],
    ['Unselectable', fixtureFolder(80, ['\\Noselect'])],
  ]);
  if (archive) {
    folders.set(archive, fixtureFolder(74, ['\\Archive'], [{ ...sample, uid: 9, subject: 'Archived receipt' }]));
  }
  return folders;
}

function imapDate(date) {
  const [, day, month, year, time] = date.toUTCString().split(' ');
  return day + '-' + month + '-' + year + ' ' + time + ' +0000';
}

function quote(value) {
  return JSON.stringify(value);
}

function literal(name, body) {
  return name + ' {' + body.length + '}\r\n' + body.toString('latin1');
}

function imapArguments(value) {
  return [...value.matchAll(/"(?:[^"\\]|\\.)*"|[^ ]+/gu)].map(([part]) => part[0] === '"' ? JSON.parse(part) : part);
}

function uidMatcher(sequence) {
  const ranges = sequence.split(',').map(part => {
    const [first, last = first] = part.split(':').map(Number);
    return [Math.min(first, last), Math.max(first, last)];
  });
  return uid => ranges.some(([first, last]) => uid >= first && uid <= last);
}

function searchPredicate(query) {
  const tokens = imapArguments(query);
  if (tokens[0] === 'CHARSET') tokens.splice(0, 2);
  let index = 0;
  function criterion() {
    const token = tokens[index++];
    if (token === 'OR') {
      const a = criterion();
      const b = criterion();
      return message => a(message) || b(message);
    }
    if (token === 'ALL') return () => true;
    if (token === 'UNDELETED') return message => !message.flags.includes('\\Deleted');
    if (token === 'SEEN' || token === 'UNSEEN') {
      return message => message.flags.includes('\\Seen') === (token === 'SEEN');
    }
    const argument = tokens[index++];
    if (token === 'FROM') return message => (message.sender ?? sender).toLowerCase().includes(argument.toLowerCase());
    if (token === 'SUBJECT') return message => message.subject.toLowerCase().includes(argument.toLowerCase());
    assert.ok(token === 'SINCE' || token === 'BEFORE', 'Unexpected search criterion ' + token);
    const boundary = Date.parse(argument + ' 00:00 UTC');
    assert.ok(Number.isFinite(boundary), 'Invalid search date ' + argument);
    return message => token === 'SINCE' ? message.date.getTime() >= boundary : message.date.getTime() < boundary;
  }
  const criteria = [];
  while (index < tokens.length) criteria.push(criterion());
  return message => criteria.every(matches => matches(message));
}

async function startMailFixture({
  username = 'mailbox@example.test',
  smtpUsername = 'smtp@example.test',
  credential = { kind: 'password', password: 'fake-imap-password', smtpPassword: 'fake-smtp-password' },
  subject = '本机测试邮件',
  smtpSecurity = 'starttls',
  archive = 'Archive',
  moveCapability = 'MOVE',
  styledReading = false,
  olderMessages = 0,
  olderUnreadMessages = 0,
  omitUidNext = false,
  quota,
} = {}) {
  const directory = await mkdtemp(resolve(tmpdir(), 'mailmanager-imap-'));
  const caPath = resolve(directory, 'ca.pem');
  const keyPath = resolve(directory, 'key.pem');
  const openssl = process.env.MAILMANAGER_OPENSSL || 'openssl';
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:' + host, '-keyout', keyPath, '-out', caPath],
  { stdio: 'ignore' });
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(caPath)]);
  const now = Date.now();
  const folders = folderLayout(subject, now, archive);
  const inbox = folders.get('INBOX');
  const messages = inbox.messages;
  inbox.omitUidNext = omitUidNext;
  if (olderMessages) {
    const template = messages[1];
    for (let index = 0; index < olderMessages; index++) {
      messages.push({ ...template, uid: 100 + index, date: new Date(now - (60 + index) * day),
        subject: '早期邮件 ' + (index + 1), flags: index < olderUnreadMessages ? '' : template.flags });
    }
    inbox.nextUid = 100 + olderMessages;
  }
  if (styledReading) {
    const address = styledWebAddress.replaceAll('&', '&amp;');
    const plain = Buffer.from('caf=E9\r\n' + styledWebAddress.replaceAll('=', '=3D'));
    const formatted = Buffer.from('<style>.fixture-card{background-color:#d4e4ff;border-radius:18px}</style><div id="reader-fixture" style="min-height:100vh">'
      + '<table width="520" align="center"><tr><td class="fixture-card" style="padding:18px">'
      + '<p>本机邮件正文</p><p><a href="' + address + '">打开邮件网页</a> <a href="#reader-end">前往正文末尾</a></p>'
      + '<a href="' + address + '"><img src="cid:reader@fixture.test" alt="邮件内嵌图片" width="40" height="28"></a></td></tr></table>'
      + '<p>用来验证长邮件只有一个滚动区的正文。</p>'.repeat(56) + '<p id="reader-end">长邮件正文结束</p></div>');
    const picture = 'R0lGODlhAQABAIAAAP8AAP///yH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==';
    const styledPlainStructure = plainStructure.replace(' 6 1 NIL', ' ' + plain.length + ' 2 NIL');
    const styledStructure = '("TEXT" "HTML" ("CHARSET" "UTF-8") "<body@fixture.test>" NIL "8BIT" '
      + formatted.length + ' 1 NIL NIL NIL)';
    const inlineStructure = '("IMAGE" "GIF" ("NAME" "card.gif") "<reader@fixture.test>" NIL "BASE64" ' + picture.length
      + ' NIL ("INLINE" ("FILENAME" "card.gif")) NIL NIL)';
    messages[0].structure = '((' + styledPlainStructure + htmlStructure + '(' + inlineStructure + styledStructure
      + ' "RELATED" ("TYPE" "text/html" "START" "<body@fixture.test>") NIL NIL) "ALTERNATIVE" NIL NIL NIL)'
      + attachmentStructure + ' "MIXED" NIL NIL NIL)';
    messages[0].parts = {
      '1.1': plain, '1.1.MIME': plainHeader,
      '1.2': html, '1.2.MIME': htmlHeader,
      '1.3.1': Buffer.from(picture), '1.3.1.MIME': Buffer.from(
        'Content-Type: image/gif; name="card.gif"\r\nContent-ID: <reader@fixture.test>\r\n'
        + 'Content-Disposition: inline; filename="card.gif"\r\nContent-Transfer-Encoding: base64\r\n\r\n',
      ),
      '1.3.2': formatted, '1.3.2.MIME': Buffer.from('Content-Type: text/html; charset=utf-8\r\nContent-ID: <body@fixture.test>\r\n\r\n'),
      2: messages[0].parts[2], '2.MIME': attachmentHeader,
    };
  }
  const received = [];
  const commands = [];
  const headerFetches = [];
  const downloadedParts = [];
  const searches = [];
  const operations = [];
  const state = { rejectSearch: false, rejectStore: false, failedFolders: new Set(), smtpResponse: 'accept' };
  let authenticated = 0;

  const imap = tls.createServer({ key, cert }, socket => {
    let input = '';
    let prefix = '';
    let literalLength = 0;
    let selectedId;
    let readOnly = true;
    socket.setEncoding('latin1');
    socket.write('* OK Loopback IMAP\r\n');
    socket.on('data', chunk => {
      input += chunk;
      for (;;) {
        if (literalLength) {
          if (input.length < literalLength) break;
          prefix += quote(Buffer.from(input.slice(0, literalLength), 'latin1').toString('utf8'));
          input = input.slice(literalLength);
          literalLength = 0;
        }
        const end = input.indexOf('\r\n');
        if (end < 0) break;
        const line = prefix + input.slice(0, end);
        prefix = '';
        input = input.slice(end + 2);
        const literalMarker = /\{(\d+)\}$/u.exec(line);
        if (literalMarker) {
          prefix = line.slice(0, literalMarker.index);
          literalLength = Number(literalMarker[1]);
          socket.write('+ Ready for fixture literal\r\n');
          continue;
        }
        const [, tag, command, args = ''] = /^(\S+) (\S+)(?: (.*))?$/.exec(line);
        commands.push(command === 'UID' ? command + ' ' + args.split(' ')[0] : command);
        let response = '';
        let status = 'OK';
        switch (command) {
          case 'CAPABILITY':
            response = '* CAPABILITY IMAP4rev1 ID AUTH=XOAUTH2 SASL-IR SPECIAL-USE ACL'
              + (moveCapability ? ' ' + moveCapability : '') + (quota ? ' QUOTA' : '') + '\r\n';
            break;
          case 'GETQUOTAROOT':
            assert.ok(quota, 'Quota is disabled for this fixture');
            response = '* QUOTAROOT "INBOX" "mailbox"\r\n* QUOTA "mailbox" (STORAGE ' + quota[0] + ' ' + quota[1] + ')\r\n';
            break;
          case 'ID':
            response = '* ID ("name" "Mail fixture" "vendor" "MailManager")\r\n';
            break;
          case 'LOGIN':
            if (credential.kind !== 'password' || args !== quote(username) + ' ' + quote(credential.password)) {
              status = 'NO [AUTHENTICATIONFAILED] private fixture server response';
            }
            break;
          case 'AUTHENTICATE': {
            const [mechanism, token] = args.split(' ');
            const expected = credential.kind === 'oauth' ? 'user=' + username + '\x01auth=Bearer ' + credential.accessToken + '\x01\x01' : '';
            if (!expected || mechanism !== 'XOAUTH2' || Buffer.from(token, 'base64').toString() !== expected) {
              status = 'NO [AUTHENTICATIONFAILED] private fixture server response';
            }
            break;
          }
          case 'LIST':
          case 'LSUB': {
            const [, pattern] = imapArguments(args);
            if (!pattern) {
              response = '* ' + command + ' (\\Noselect) "/" ""\r\n';
              break;
            }
            for (const [id, folder] of folders) {
              if (pattern !== '*' && pattern !== id) continue;
              response += '* ' + command + ' (' + folder.attributes.join(' ') + ') "/" ' + quote(id) + '\r\n';
            }
            break;
          }
          case 'MYRIGHTS': {
            const [id] = imapArguments(args);
            response = '* MYRIGHTS ' + quote(id) + ' ' + folders.get(id).rights + '\r\n';
            break;
          }
          case 'CREATE': {
            const [id] = imapArguments(args);
            if (folders.has(id)) status = 'NO [ALREADYEXISTS]';
            else folders.set(id, fixtureFolder(81, []));
            operations.push({ command, folderId: id });
            break;
          }
          case 'SUBSCRIBE':
            break;
          case 'EXAMINE':
          case 'SELECT': {
            const [id] = imapArguments(args);
            const folder = folders.get(id);
            if (!folder || folder.attributes.includes('\\Noselect')) {
              status = 'NO [NONEXISTENT]';
              break;
            }
            readOnly = command === 'EXAMINE' || !folder.rights.includes('s');
            selectedId = id;
            response = '* FLAGS (\\Seen \\Deleted)\r\n* ' + folder.messages.length + ' EXISTS\r\n* 0 RECENT\r\n'
              + '* OK [UIDVALIDITY ' + folder.uidValidity + '] Current validity\r\n';
            if (!folder.omitUidNext) response += '* OK [UIDNEXT ' + folder.nextUid + '] Next identifier\r\n';
            status = readOnly ? 'OK [READ-ONLY]' : 'OK [READ-WRITE]';
            break;
          }
          case 'UID': {
            const folder = folders.get(selectedId);
            assert.ok(folder, 'UID command needs a selected folder');
            if (args.startsWith('SEARCH ')) {
              const query = args.slice('SEARCH '.length);
              searches.push({ folderId: selectedId, query });
              if (state.rejectSearch || state.failedFolders.has(selectedId)) status = 'NO private fixture server response';
              else response = '* SEARCH ' + folder.messages.filter(searchPredicate(query)).map(message => message.uid).join(' ') + '\r\n';
              break;
            }
            if (args.startsWith('STORE ')) {
              assert.ok(!readOnly, 'Cannot write a read-only folder');
              const [, range, target, flag] = /^STORE ([\d:,]+) ([+-]FLAGS\.SILENT) \((\\Seen|\\Deleted)\)$/u.exec(args);
              const matches = uidMatcher(range);
              for (const message of folder.messages) {
                if (!matches(message.uid)) continue;
                operations.push({ command: 'UID STORE', folderId: selectedId, uid: message.uid, target });
                if (state.rejectStore) continue;
                const flags = new Set(message.flags.split(' ').filter(Boolean));
                if (target[0] === '+') flags.add(flag);
                else flags.delete(flag);
                message.flags = [...flags].join(' ');
              }
              if (state.rejectStore) status = 'NO private fixture server response';
              break;
            }
            if (/^(?:MOVE|COPY|EXPUNGE) /u.test(args)) {
              assert.ok(!readOnly, 'Cannot write a read-only folder');
              const [operation, rawUid, target] = imapArguments(args);
              const uid = Number(rawUid);
              const index = folder.messages.findIndex(message => message.uid === uid);
              operations.push({ command: 'UID ' + operation, folderId: selectedId, uid, target });
              if (index === -1) break;
              const message = folder.messages[index];
              if (operation === 'COPY' || operation === 'MOVE') {
                const destination = folders.get(target);
                assert.ok(destination?.rights.includes('i'), 'Invalid move target');
                const assigned = destination.nextUid++;
                destination.messages.push({ ...message, uid: assigned });
                status = 'OK [COPYUID ' + destination.uidValidity + ' ' + uid + ' ' + assigned + ']';
                if (operation === 'MOVE') {
                  folder.messages.splice(index, 1);
                  response = '* ' + (index + 1) + ' EXPUNGE\r\n';
                }
              } else {
                assert.ok(message.flags.includes('\\Deleted'), 'UID EXPUNGE requires Deleted');
                folder.messages.splice(index, 1);
                response = '* ' + (index + 1) + ' EXPUNGE\r\n';
              }
              break;
            }
            assert.match(args, /^FETCH /);
            assert.doesNotMatch(args, /\bBODY\[/i);
            const [, range, query] = /^FETCH ([\d:,]+) (.+)$/.exec(args);
            const matches = uidMatcher(range);
            for (const [index, message] of folder.messages.entries()) {
              if (!matches(message.uid)) continue;
              const items = ['UID ' + message.uid];
              if (query.includes('FLAGS')) items.push('FLAGS (' + message.flags + ')');
              if (query.includes('INTERNALDATE')) items.push('INTERNALDATE ' + quote(imapDate(message.date)));
              if (query.includes('RFC822.SIZE')) items.push('RFC822.SIZE 900');
              if (query.includes('BODYSTRUCTURE')) {
                headerFetches.push(message.uid);
                items.push('BODYSTRUCTURE ' + message.structure);
              }
              if (query.includes('ENVELOPE')) {
                const name = '=?UTF-8?B?' + Buffer.from(message.subject).toString('base64') + '?=';
                const [local, domain] = (message.sender ?? sender).split('@');
                const from = '(("Sender" NIL ' + quote(local) + ' ' + quote(domain) + '))';
                const reply = '((NIL NIL "reply" "example.test"))';
                const to = '((NIL NIL "to" "example.test"))';
                items.push('ENVELOPE (NIL ' + quote(name) + ' ' + from + ' ' + from + ' ' + reply
                  + ' ' + to + ' NIL NIL "<parent@example.test>" "<message@example.test>")');
              }
              if (query.includes('HEADER.FIELDS')) {
                items.push(literal('BODY[HEADER.FIELDS (REFERENCES)]', references));
              }
              for (const partMatch of query.matchAll(/BODY\.PEEK\[([.\dA-Z]+)\](?:<(\d+)\.(\d+)>)?/gi)) {
                const [, part, start, length] = partMatch;
                const name = part.toUpperCase();
                const body = message.parts[name];
                assert.ok(body, 'Unexpected body section ' + name);
                if (start === undefined) items.push(literal('BODY[' + name + ']', body));
                else {
                  downloadedParts.push({ uid: message.uid, part: name });
                  const from = Number(start);
                  items.push(literal('BODY[' + name + ']' + '<' + start + '>', body.subarray(from, from + Number(length))));
                }
              }
              response += '* ' + (index + 1) + ' FETCH (' + items.join(' ') + ')\r\n';
            }
            break;
          }
          case 'EXPUNGE':
            assert.fail('Plain EXPUNGE must never be sent');
            break;
          default:
            status = 'BAD Unexpected fixture command';
        }
        const writing = response + tag + ' ' + status + ' Fixture\r\n';
        socket.write(Buffer.from(writing, 'latin1'));
      }
    });
  });

  const smtp = new SMTPServer({
    secure: smtpSecurity === 'tls',
    key, cert, logger: false, authMethods: ['PLAIN', 'XOAUTH2'], disableReverseLookup: true,
    onAuth(auth, session, callback) {
      assert.ok(session.secure);
      const valid = credential.kind === 'oauth'
        ? auth.username === smtpUsername && auth.accessToken === credential.accessToken
        : auth.username === smtpUsername && auth.password === (credential.smtpPassword ?? credential.password);
      if (!valid) {
        callback(Object.assign(new Error('private fixture SMTP response'), { responseCode: 535 }));
        return;
      }
      authenticated += 1;
      callback(null, { user: auth.username });
    },
    onRcptTo(address, _session, callback) {
      callback(address.address === blockedRecipient ? Object.assign(new Error('private fixture SMTP response'), { responseCode: 550 }) : null);
    },
    onData(stream, session, callback) {
      buffer(stream).then(source => {
        const envelope = {
          from: session.envelope.mailFrom.address,
          to: session.envelope.rcptTo.map(({ address }) => address),
        };
        received.push({ source, envelope });
        if (state.smtpResponse === 'disconnect') {
          const connection = [...smtp.connections].find(candidate => candidate.session.id === session.id);
          connection.close();
        } else if (state.smtpResponse === 'reject') {
          callback(Object.assign(new Error('private fixture SMTP response'), { responseCode: 554 }));
        } else {
          callback();
        }
      }, callback);
    },
  });

  imap.listen(0, host);
  smtp.listen(0, host);
  await Promise.all([once(imap, 'listening'), once(smtp.server, 'listening')]);

  return {
    connection: {
      username, smtpUsername,
      imap: { host, port: imap.address().port, security: 'tls' },
      smtp: { host, port: smtp.server.address().port, security: smtpSecurity },
    },
    credential, caPath, received, commands, headerFetches, downloadedParts, state, messages, folders, searches, operations,
    get authenticated() { return authenticated; },
    async close() {
      await Promise.all([new Promise(resolve => imap.close(resolve)), new Promise(resolve => smtp.close(resolve))]);
      await Promise.all([unlink(caPath), unlink(keyPath)]);
      await rmdir(directory);
    },
  };
}

module.exports = { startMailFixture, historySubject, historySender, styledWebAddress };

async function verify() {
  const { createImapAdapter } = require('../dist/desktop/main/adapters/imap.js');
  const fixture = await startMailFixture({ archive: 'Cold Storage' });
  const { connection, credential, caPath, received, commands, downloadedParts, state, messages } = fixture;
  const adapter = createImapAdapter(connection, async () => credential);
  const currentCas = tls.getCACertificates('default');
  const safeError = (code, wording) => error => {
    assert.equal(error.name, 'MailError');
    assert.equal(error.code, code);
    if (wording) assert.match(error.message, wording);
    assert.doesNotMatch(error.message, /private fixture|fake-/);
    return true;
  };

  try {
    await assert.rejects(adapter.test(), safeError('network'));
    assert.equal(commands.length, 0);
    tls.setDefaultCACertificates([...currentCas, await readFile(caPath, 'utf8')]);
    await adapter.test();
    assert.equal(fixture.authenticated, 1);
    assert.equal(received.length, 0);
    const wrongImap = createImapAdapter(connection, async () => ({ ...credential, password: 'wrong-fake-password' }));
    const wrongSmtp = createImapAdapter(connection, async () => ({ ...credential, smtpPassword: 'wrong-fake-password' }));
    await assert.rejects(wrongImap.test(), safeError('auth'));
    await assert.rejects(wrongSmtp.test(), safeError('auth'));

    const noStarttls = createPlainServer(socket => {
      socket.setEncoding('utf8');
      socket.write('* OK Loopback plaintext IMAP\r\n');
      socket.on('data', chunk => {
        assert.doesNotMatch(chunk, /\bLOGIN\b|\bAUTHENTICATE\b/i);
        const [tag] = chunk.split(' ');
        socket.write('* CAPABILITY IMAP4rev1\r\n' + tag + ' OK Fixture\r\n');
      });
    });
    noStarttls.listen(0, host);
    await once(noStarttls, 'listening');
    try {
      const starttls = { ...connection, imap: { host, port: noStarttls.address().port, security: 'starttls' } };
      await assert.rejects(createImapAdapter(starttls, async () => credential).test(), safeError('network'));
    } finally {
      await new Promise(resolve => noStarttls.close(resolve));
    }
    const plainSmtp = createPlainServer(socket => {
      socket.setEncoding('utf8');
      socket.write('220 Loopback plaintext SMTP\r\n');
      socket.on('data', chunk => {
        assert.doesNotMatch(chunk, /^\s*AUTH\b/im);
        socket.write(chunk.startsWith('STARTTLS') ? '454 TLS unavailable\r\n' : '250 fixture\r\n');
      });
    });
    plainSmtp.listen(0, host);
    await once(plainSmtp, 'listening');
    try {
      const starttls = { ...connection, smtp: { host, port: plainSmtp.address().port, security: 'starttls' } };
      await assert.rejects(createImapAdapter(starttls, async () => credential).test(), safeError('network', /安全连接失败/));
    } finally {
      await new Promise(resolve => plainSmtp.close(resolve));
    }

    const cutoff = new Date((messages[1].date.getTime() + messages[2].date.getTime()) / 2);
    const listed = await adapter.listInbox(cutoff, 3);
    assert.deepEqual(listed.map(item => [item.id, item.unread, item.hasAttachments]), [
      ['73:9', true, true], ['73:10', false, false],
    ]);
    assert.equal(listed[0].sender.address, sender);
    assert.deepEqual((await adapter.listInbox(cutoff, 1)).map(item => item.id), ['73:9']);
    assert.equal(downloadedParts.length, 0);
    state.rejectSearch = true;
    await assert.rejects(adapter.listInbox(cutoff, 3), safeError('network'));
    state.rejectSearch = false;

    await assert.rejects(adapter.readMessage('72:9'), safeError('missing'));
    const detail = await adapter.readMessage('73:9');
    assert.equal(detail.text, 'café');
    assert.equal(detail.html, html.toString());
    assert.deepEqual(detail.replyTo.map(({ address }) => address), ['reply@example.test']);
    assert.deepEqual(detail.recipients.map(({ address }) => address), [recipient]);
    assert.equal(detail.messageId, '<message@example.test>');
    assert.deepEqual(detail.references, ['<root@example.test>', '<parent@example.test>']);
    assert.deepEqual(detail.attachments.map(({ id, name }) => [id, name]), [['2', attachmentName]]);
    assert.equal((await adapter.readMessage('73:10')).text, '本机邮件正文');
    assert.deepEqual(downloadedParts, [{ uid: 9, part: '1.1' }, { uid: 9, part: '1.2' }, { uid: 10, part: 'TEXT' }]);
    await assert.rejects(adapter.readAttachment('73:9', '1.2'), safeError('missing'));
    assert.deepEqual(await adapter.readAttachment('73:9', '2'), { name: attachmentName, content: attachment });
    assert.ok(commands.includes('EXAMINE'));
    assert.ok(!commands.includes('SELECT'));

    const folderList = new Map((await adapter.listFolders()).map(folder => [folder.id, folder]));
    assert.deepEqual(folderList.get('INBOX'), {
      id: 'INBOX', name: '收件箱', kind: 'inbox', canMoveFrom: true, canMoveTo: true,
    });
    assert.equal(folderList.get('Cold Storage').kind, 'archive');
    assert.equal(folderList.get('Spam').kind, 'junk');
    assert.ok(!folderList.has('Unselectable'));
    assert.equal(folderList.get('Shared').canMoveFrom, false);
    assert.equal(folderList.get('Shared').canMoveTo, false);
    const projectFolder = folderList.get('Projects');
    const projectMessages = fixture.folders.get('Projects').messages;
    const eventTime = Math.trunc(projectMessages[0].date.getTime() / 1000) * 1000;
    assert.deepEqual((await adapter.listFolder(projectFolder, new Date(Date.now() - 30 * day), 10))
      .map(({ id, folderId }) => [id, folderId]), [['75:10', 'Projects']]);

    const filters = {
      sender: '@example.test',
      subject: 'milestone',
      keyword: 'historian',
      since: new Date(eventTime).toISOString(),
      before: new Date(eventTime + 1000).toISOString(),
      read: 'read',
    };
    const history = await adapter.search(filters, null, 100);
    assert.deepEqual(history.messages.map(({ id, subject, sender }) => [id, subject, sender.address]), [
      ['75:9', historySubject, historySender],
    ]);
    assert.deepEqual(new Set(history.checkedFolders), new Set(['收件箱', 'Cold Storage', 'Projects', 'Shared']));
    assert.deepEqual(history.notCheckedFolders, []);
    assert.equal(history.limited, false);
    assert.ok(fixture.searches.some(({ folderId, query }) => folderId === 'Projects'
      && /OR FROM .?historian.? SUBJECT .?historian.?/u.test(query) && query.includes('SINCE') && query.includes('BEFORE')));
    assert.deepEqual((await adapter.search({ ...filters, before: filters.since }, projectFolder, 100)).messages, []);
    assert.deepEqual((await adapter.search({ ...filters, read: 'unread' }, projectFolder, 100)).messages, []);
    const exactTrash = await adapter.search({ keyword: 'milestone', read: 'all' }, folderList.get('Trash'), 100);
    assert.deepEqual(exactTrash.messages.map(({ folderId }) => folderId), ['Trash']);
    const unicodeSubject = await adapter.search({ subject: '纯 HTML', read: 'read' }, folderList.get('INBOX'), 100);
    assert.deepEqual(unicodeSubject.messages.map(({ id }) => id), ['73:10']);

    fixture.state.failedFolders.add('Projects');
    const partial = await adapter.search({ keyword: 'project', read: 'all' }, null, 100);
    assert.deepEqual(partial.messages.map(({ folderId }) => folderId), ['Shared']);
    assert.deepEqual(partial.notCheckedFolders, ['Projects']);
    assert.match(partial.error, /搜索/);
    fixture.state.failedFolders.clear();

    for (let offset = 0; offset < 105; offset++) {
      projectMessages.push({ ...projectMessages[0], uid: 100 + offset, subject: 'Pagination test',
        date: new Date(eventTime - offset * 1000) });
    }
    const limited = await adapter.search({ subject: 'Pagination test', read: 'read' }, null, 500);
    assert.equal(limited.messages.length, 100);
    assert.equal(limited.limited, true);
    projectMessages.splice(2);

    await assert.rejects(adapter.setRead('Projects', '73:9', false), safeError('missing'));
    await adapter.setRead('Projects', '75:9', false);
    assert.equal(projectMessages[0].flags, '');
    assert.equal(messages[0].flags, '');
    await adapter.setRead('Projects', '75:9', true);
    assert.equal(projectMessages[0].flags, '\\Seen');
    await assert.rejects(adapter.setRead('Shared', '79:10', false), safeError('invalid', /只读/));

    const rejected = [];
    state.rejectStore = true;
    await adapter.markInboxRead(['73:9'], batch => rejected.push(...batch));
    state.rejectStore = false;
    assert.deepEqual(rejected.map(({ id }) => id), ['73:9']);
    assert.match(rejected[0].error, /未确认/);
    assert.equal(messages[0].flags, '');

    const beforeBatch = fixture.operations.length;
    const outcomes = [];
    await adapter.markInboxRead(['77:12', '73:9', '73:10', '73:999'], batch => outcomes.push(...batch));
    assert.deepEqual(outcomes.filter(({ error }) => !error), [{ id: '73:9' }, { id: '73:10' }]);
    assert.deepEqual(outcomes.filter(({ error }) => error).map(({ id }) => id), ['77:12', '73:999']);
    assert.deepEqual(fixture.operations.slice(beforeBatch).map(({ uid }) => uid), [9, 10]);
    assert.equal(messages[0].flags, '\\Seen');
    assert.equal(messages[1].flags, '\\Seen');

    await assert.rejects(adapter.move('INBOX', '73:9', 'Shared'), safeError('invalid'));
    await adapter.move('INBOX', '73:9', 'Projects');
    assert.deepEqual(fixture.operations.at(-1), { command: 'UID MOVE', folderId: 'INBOX', uid: 9, target: 'Projects' });
    await assert.rejects(adapter.readMessage('73:9'), safeError('missing'));
    assert.equal((await adapter.readMessage('75:11', 'Projects')).text, 'café');
    assert.deepEqual(await adapter.readAttachment('75:11', '2', 'Projects'), { name: attachmentName, content: attachment });
    await adapter.archive('Projects', '75:11');
    assert.deepEqual(fixture.operations.at(-1), {
      command: 'UID MOVE', folderId: 'Projects', uid: 11, target: 'Cold Storage',
    });
    assert.equal((await adapter.readMessage('74:10', 'Cold Storage')).text, 'café');

    const outgoing = {
      from: { name: '测试发件人', address: connection.username },
      to: [recipient], cc: [], bcc: ['bcc@example.test'], subject: '回复测试', text: '本机 SMTP 测试',
      attachments: [{ name: 'sample.pem', path: caPath }],
      reply: { messageId: detail.messageId, references: detail.references },
    };
    await adapter.send(outgoing);
    const sent = await simpleParser(received[0].source);
    assert.deepEqual(received[0].envelope, { from: connection.username, to: [recipient, 'bcc@example.test'] });
    assert.equal(sent.from.value[0].address, connection.username);
    assert.equal(sent.subject, outgoing.subject);
    assert.equal(sent.text.trim(), outgoing.text);
    assert.equal(sent.inReplyTo, detail.messageId);
    assert.deepEqual(sent.references, [...detail.references, detail.messageId]);
    assert.deepEqual(sent.attachments[0].content, await readFile(caPath));
    assert.ok(!sent.bcc);
    await assert.rejects(adapter.send({ ...outgoing, to: [recipient, blockedRecipient] }), safeError('send', /部分收件人/));
    assert.equal(received.length, 2);
    state.smtpResponse = 'reject';
    await assert.rejects(adapter.send(outgoing), safeError('send', /未接受/));
    assert.equal(received.length, 3);
    state.smtpResponse = 'disconnect';
    await assert.rejects(adapter.send(outgoing), safeError('send', /可能已经发出/));
    assert.equal(received.length, 4);

    const oauth = await startMailFixture({
      credential: { kind: 'oauth', accessToken: 'fake-access-token' }, smtpSecurity: 'tls', styledReading: true,
    });
    try {
      tls.setDefaultCACertificates([...currentCas, await readFile(oauth.caPath, 'utf8')]);
      const client = createImapAdapter(oauth.connection, async () => oauth.credential);
      await client.test();
      assert.equal(oauth.authenticated, 1);
      assert.equal(oauth.received.length, 0);
      const raw = await client.readMessage('73:9');
      assert.equal(raw.text.replaceAll('\r\n', '\n'), 'café\n' + styledWebAddress);
      assert.equal(raw.html.match(/本机邮件正文/gu).length, 1);
      assert.deepEqual(oauth.downloadedParts.map(({ part }) => part), ['1.1', '1.3.2']);
      const formatted = await client.readMessage('73:9', undefined, async (html, images) => {
        assert.match(html, /id="reader-end"/u);
        assert.deepEqual(images.map(({ contentId }) => contentId), ['<reader@fixture.test>']);
        assert.equal((await images[0].load(1024)).subarray(0, 6).toString(), 'GIF89a');
        return '<p>选中的正文</p>';
      });
      assert.equal(formatted.html, '<p>选中的正文</p>');
      assert.deepEqual(oauth.downloadedParts.map(({ part }) => part), ['1.1', '1.3.2', '1.1', '1.3.2', '1.3.1']);
    } finally {
      await oauth.close();
    }

    const uidplus = await startMailFixture({ archive: null, moveCapability: 'UIDPLUS' });
    try {
      tls.setDefaultCACertificates([...currentCas, await readFile(uidplus.caPath, 'utf8')]);
      uidplus.messages.find(({ uid }) => uid === 12).flags = '\\Deleted';
      const client = createImapAdapter(uidplus.connection, async () => uidplus.credential);
      await client.archive('INBOX', '73:9');
      assert.deepEqual(uidplus.operations.map(({ command }) => command), ['CREATE', 'UID COPY', 'UID STORE', 'UID EXPUNGE']);
      assert.deepEqual(uidplus.messages.map(({ uid }) => uid), [10, 12]);
      assert.equal(uidplus.folders.get('Archive').messages.length, 1);
    } finally {
      await uidplus.close();
    }

    const unsupported = await startMailFixture({ moveCapability: null });
    try {
      tls.setDefaultCACertificates([...currentCas, await readFile(unsupported.caPath, 'utf8')]);
      const client = createImapAdapter(unsupported.connection, async () => unsupported.credential);
      assert.ok((await client.listFolders()).every(folder => !folder.canMoveFrom && !folder.canMoveTo));
      await assert.rejects(client.move('INBOX', '73:9', 'Projects'), safeError('invalid'));
      assert.deepEqual(unsupported.operations, []);
    } finally {
      await unsupported.close();
    }
  } finally {
    tls.setDefaultCACertificates(currentCas);
    await fixture.close();
  }
  console.log('IMAP and SMTP loopback verified');
}

if (require.main === module) {
  verify().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
