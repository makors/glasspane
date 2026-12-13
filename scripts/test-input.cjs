// Exercise the bundled emulator without booting Windows or downloading a disk.
const assert = require('node:assert/strict');
const path = require('node:path');
const { V86 } = require('../assets/v86/libv86.js');

const asset = file => path.join(__dirname, '../assets/v86', file);
const vm = new V86({
  wasm_path: asset('v86.wasm'),
  bios: { url: asset('seabios.bin') },
  vga_bios: { url: asset('vgabios.bin') },
  acpi: true,
  memory_size: 32 * 1024 * 1024,
  hda: { buffer: new ArrayBuffer(1024 * 1024) },
  autostart: false,
  disable_speaker: true,
  net_device: { type: 'none' },
});

const timeout = setTimeout(() => { throw new Error('v86 initialization timed out'); }, 15000);
vm.add_listener('emulator-ready', async () => {
  clearTimeout(timeout);
  try {
    // Read through the same dispatch table as the guest. Calling the PS/2
    // device directly would miss a port overwritten by another device.
    const io = vm.v86.cpu.io;
    function receive(aux, bytes) {
      for(const byte of bytes) {
        assert.equal(io.port_read8(0x64) & 0x21, aux ? 0x21 : 1, 'PS/2 status');
        assert.equal(io.port_read8(0x60), byte, 'PS/2 data');
      }
      assert.equal(io.port_read8(0x64) & 1, 0, 'queue drained');
    }

    io.port_write8(0x60, 0xf4); // Enable keyboard scanning.
    receive(false, [0xfa]);
    const ctrlEsc = [0x1d, 0x01, 0x81, 0x9d];
    await vm.keyboard_send_scancodes(ctrlEsc);
    receive(false, ctrlEsc);

    io.port_write8(0x64, 0xd4); // Send next command to the mouse.
    io.port_write8(0x60, 0xf4);
    receive(true, [0xfa]);
    vm.bus.send('mouse-delta', [5, 3]);
    receive(true, [8, 5, 3]);
    vm.bus.send('mouse-click', [true, false, false]);
    receive(true, [9, 0, 0]);
    vm.bus.send('mouse-click', [false, false, false]);
    receive(true, [8, 0, 0]);
    const state = await vm.save_state();
    await vm.restore_state(state);
    await vm.keyboard_send_scancodes(ctrlEsc);
    receive(false, ctrlEsc);
    vm.bus.send('mouse-delta', [7, 2]);
    receive(true, [8, 7, 2]);
    console.log('PS/2 keyboard and mouse passed before and after restore');
  } finally {
    await vm.destroy();
  }
});
