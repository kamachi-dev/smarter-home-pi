export const acControlScript = `
    function getAcTestOptions() {
      const tempEl = document.getElementById('ac-test-temp');
      const modeEl = document.getElementById('ac-test-mode');
      return {
        temperature: tempEl ? Number(tempEl.value) : 24,
        mode: modeEl ? modeEl.value : 'cool',
        fan: 'auto'
      };
    }

    function renderAcTestPanel() {
      const container = document.getElementById('ac-test-rooms-list');
      const masterBtn = document.getElementById('ac-master-test-btn');
      const rooms = state.rooms || [];
      const anyOn = rooms.some(r => Boolean(r.ac_power));

      if (masterBtn) {
        masterBtn.textContent = anyOn ? 'ALL AC: ON' : 'ALL AC: OFF';
        masterBtn.className = anyOn
          ? 'px-3.5 py-1.5 rounded-xl text-xs font-extrabold uppercase tracking-wider bg-sky-500/20 border border-sky-400/50 text-sky-300 hover:bg-red-500/20 hover:border-red-400/50 hover:text-red-300 transition-all active:scale-95'
          : 'px-3.5 py-1.5 rounded-xl text-xs font-extrabold uppercase tracking-wider bg-stone-800 border border-stone-700 text-stone-300 hover:bg-sky-500/20 hover:border-sky-500/40 hover:text-sky-300 transition-all active:scale-95';
      }

      if (!container) return;
      if (rooms.length === 0) {
        container.innerHTML = '<p class="text-stone-500 font-mono text-[11px]">No rooms synced yet.</p>';
        return;
      }

      container.innerHTML = rooms.map(room => {
        const isOn = Boolean(room.ac_power);
        const rxPin = room.ir_rx_gpio !== null && room.ir_rx_gpio !== undefined ? 'IR RX GPIO ' + room.ir_rx_gpio : 'No IR RX';
        const txPin = room.ir_tx_gpio !== null && room.ir_tx_gpio !== undefined ? 'IR TX GPIO ' + room.ir_tx_gpio : 'No IR TX';
        const btnClass = isOn
          ? 'px-3 py-1 rounded-lg text-[11px] font-bold bg-sky-500/25 border border-sky-400/50 text-sky-300 hover:bg-red-500/25 hover:border-red-400/50 hover:text-red-300 transition-all'
          : 'px-3 py-1 rounded-lg text-[11px] font-bold bg-stone-850 border border-stone-700 text-stone-400 hover:bg-sky-500/20 hover:border-sky-400/40 hover:text-sky-300 transition-all';
        return '<div class="flex items-center justify-between gap-2 p-3 rounded-xl bg-stone-950/70 border ' +
          (isOn ? 'border-sky-500/40' : 'border-stone-850') + '">' +
          '<div class="min-w-0">' +
            '<div class="font-bold text-stone-100 truncate">' + escapeHtml(room.name || room.id) + '</div>' +
            '<div class="text-[10px] font-mono text-stone-400 truncate">' + rxPin + ' • ' + txPin + '</div>' +
          '</div>' +
          '<button onclick="toggleRoomAcTest(\\'' + room.id + '\\', ' + (!isOn) + ')" class="' + btnClass + '">' +
            (isOn ? 'ON' : 'OFF') +
          '</button>' +
        '</div>';
      }).join('');
    }

    async function toggleRoomAcTest(roomId, nextPower) {
      const room = (state.rooms || []).find(r => r.id === roomId);
      if (room) {
        room.ac_power = nextPower;
        renderAcTestPanel();
      }
      try {
        const opts = getAcTestOptions();
        const res = await fetch('/api/rooms/' + encodeURIComponent(roomId) + '/ac/power', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ power: nextPower, ...opts })
        });
        const data = await res.json();
        if (data && Array.isArray(data.rooms)) {
          state.rooms = data.rooms;
        }
        renderAcTestPanel();
      } catch (_) {}
    }

    async function toggleMasterAcTest() {
      const anyOn = (state.rooms || []).some(r => Boolean(r.ac_power));
      const nextPower = !anyOn;
      (state.rooms || []).forEach(r => { r.ac_power = nextPower; });
      renderAcTestPanel();
      try {
        const opts = getAcTestOptions();
        const res = await fetch('/api/ac/master', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ power: nextPower, ...opts })
        });
        const data = await res.json();
        if (data && Array.isArray(data.rooms)) {
          state.rooms = data.rooms;
        }
        renderAcTestPanel();
      } catch (_) {}
    }

    window.renderAcTestPanel = renderAcTestPanel;
    window.toggleRoomAcTest = toggleRoomAcTest;
    window.toggleMasterAcTest = toggleMasterAcTest;
`;
