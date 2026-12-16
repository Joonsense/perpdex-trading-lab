#!/usr/bin/env node
// lg-1 liquidation guard (lib/fcopp/vfguard.mjs). launchd com.perpdexlab.fcvolfarm-guard every 30 s.
// Reads only the two vf venue states (sidecar, no orders) while a live pair is open; orders only when a leg is gone.
// Exits at once when the vf mode is not live or no pair is open. No HL call.
import { sidecar } from '../../lib/fcopp/exec.mjs';
import { readVfQuotes } from '../../lib/fcopp/volquotes.mjs';
import { sendMessage } from '../../lib/telegram.mjs';
import { alertBody } from '../../lib/fcopp/notify.mjs';
import { runVfGuard } from '../../lib/fcopp/vfguard.mjs';

const g = await runVfGuard({ call: sidecar, readQuotes: readVfQuotes, send: (t) => sendMessage(alertBody(t, 'real'), { preview: false, real: true }) });
if (g.act !== 'none' && g.act !== 'ok') console.log(`${new Date().toISOString()} vf guard ${g.act}${g.why ? ` (${g.why})` : ''}${g.stop ? ` STOP ${g.stop}` : ''}${g.events ? ` ${JSON.stringify(g.events)}` : ''}`);
