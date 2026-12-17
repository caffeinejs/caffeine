// A sandboxed BullMQ processor: BullMQ loads this file in a process of its own. CommonJS, so it needs no build.
module.exports = async job => ({ size: job.data.url.length, pid: process.pid })
