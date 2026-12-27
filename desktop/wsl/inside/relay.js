// Joins this process's input and output to the service's socket file: one request, or the event stream.
'use strict';
const socket = require('node:net').connect(process.argv[2]);
process.stdin.on('end', () => socket.destroy()).pipe(socket, { end: false });
socket.pipe(process.stdout);
socket.on('error', () => { process.exitCode = 1; }).on('close', () => process.stdin.destroy());
