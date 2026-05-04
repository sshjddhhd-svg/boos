module.exports = function ({ api, models, Users, Threads, Currencies, globalData, usersData, threadsData, message }) {
  const humanTyping = (() => { try { return require("../humanTyping"); } catch (_) { return null; } })();
  // [PROTECT] sandbox + per-command error budget
  const _sandbox   = (() => { try { return require("../commandSandbox");     } catch (_) { return null; } })();
  const _errBudget = (() => { try { return require("../commandErrorBudget"); } catch (_) { return null; } })();
  const EVENT_TIMEOUT_MS = 15 * 1000;

  return function ({ event, message: _message }) {
    const message = _message;
    const { allowInbox, ADMINBOT } = global.config;
    const { userBanned, threadBanned } = global.data;
    const { commands, eventRegistered } = global.client;

    if (!event.senderID || !event.threadID) return;

    // [PROTECT] graceful-shutdown drain — accept no new event work once draining.
    if (global.__draining === true) return;

    const senderID = String(event.senderID);
    const threadID = String(event.threadID);

    // [PROTECT] raid lock guard — same as handleCommand.
    if (global.lockBot === true && !(ADMINBOT || []).includes(senderID)) return;

    if (userBanned.has(senderID) || threadBanned.has(threadID)) return;
    if (allowInbox === false && senderID === threadID) return;

    for (const eventReg of eventRegistered) {
      const cmd = commands.get(eventReg);
      if (!cmd || !cmd.handleEvent) continue;

      // [PROTECT] error-budget trip — skip event handlers that are repeatedly failing.
      try {
        const _name = cmd?.config?.name || eventReg;
        if (_errBudget && _errBudget.isTripped(_name)) continue;
      } catch (_) {}

      var getText2;
      if (cmd.languages && typeof cmd.languages == 'object') {
        getText2 = (...values) => {
          const lang = cmd.languages[global.config.language] || {};
          var text = lang[values[0]] || '';
          for (var i = values.length - 1; i > 0; i--) {
            text = text.replace(new RegExp('%' + i, 'g'), values[i]);
          }
          return text;
        };
      } else {
        getText2 = () => {};
      }

      try {
        const _origSend = api.sendMessage.bind(api);
        const _wrappedApi = Object.assign(Object.create(api), {
          sendMessage: async function (msg, tid, ...rest) {
            if (humanTyping) {
              const _target = tid || threadID;
              const delay = humanTyping.calcDelay(msg, _target);
              if (delay > 0) await humanTyping.simulateTyping(api, _target, delay);
            }
            return _origSend(msg, tid, ...rest);
          }
        });

        const Obj = {
          event,
          api: _wrappedApi,
          models,
          Users,
          Threads,
          Currencies,
          usersData,
          threadsData,
          message,
          getText: getText2
        };

        // [PROTECT] Wrap in sandbox timeout (15s) so a hung handleEvent can never
        // freeze the dispatcher. Any rejection is funnelled into the error budget
        // so a chronically failing command event handler auto-disables for 1h.
        const _cmdName = cmd?.config?.name || eventReg;
        const _evtPromise = _sandbox
          ? _sandbox.runWithTimeout(() => cmd.handleEvent(Obj), 'cmdEvt:' + _cmdName, EVENT_TIMEOUT_MS)
          : Promise.resolve().then(() => cmd.handleEvent(Obj));
        _evtPromise.catch(error => {
          console.error(
            '[handleCommandEvent] Unhandled rejection in handleEvent:',
            _cmdName,
            error?.message || error
          );
          try { if (_errBudget) _errBudget.record(_cmdName, error); } catch (_) {}
        });
      } catch (error) {
        console.error('[handleCommandEvent] Sync error in handleEvent:', cmd?.config?.name, error?.message || error);
        try { if (_errBudget) _errBudget.record(cmd?.config?.name || eventReg, error); } catch (_) {}
      }
    }
  };
};
