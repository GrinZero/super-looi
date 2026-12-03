// Freestanding Linux guest regression for SMOV vector element sign-extension.
// Build: clang --target=aarch64-linux-musl -nostdlib -static -fuse-ld=lld
//        -Wl,-e,_start arm64-smov.S -o arm64-smov
// Run in the App Linux guest. Exit bits:
//   1 = smov w, b   2 = smov x, b   4 = smov w, h   8 = smov x, h   16 = smov x, s
.text
.global _start
_start:
    adrp x0, vec_data
    add x0, x0, :lo12:vec_data
    ldr q0, [x0]
    mov x19, #0

    // Bit 0: smov w, v0.b[idx] (negative low, positive low, negative high)
    smov w1, v0.b[0]
    movz x2, #0xff80
    movk x2, #0xffff, lsl #16
    cmp x1, x2
    b.ne fail_wb
    smov w1, v0.b[1]
    movz x2, #0x007f
    cmp x1, x2
    b.ne fail_wb
    smov w1, v0.b[15]
    movz x2, #0xffff
    movk x2, #0xffff, lsl #16
    cmp x1, x2
    b.eq test_xb
fail_wb:
    orr x19, x19, #1

test_xb:
    // Bit 1: smov x, v0.b[idx]
    smov x1, v0.b[0]
    mov x2, #-128
    cmp x1, x2
    b.ne fail_xb
    smov x1, v0.b[1]
    mov x2, #127
    cmp x1, x2
    b.ne fail_xb
    smov x1, v0.b[15]
    mov x2, #-1
    cmp x1, x2
    b.eq test_wh
fail_xb:
    orr x19, x19, #2

test_wh:
    // Bit 2: smov w, v0.h[idx] (low and high half)
    smov w1, v0.h[1]
    movz x2, #0x8001
    movk x2, #0xffff, lsl #16
    cmp x1, x2
    b.ne fail_wh
    smov w1, v0.h[4]
    movz x2, #0x7ffe
    cmp x1, x2
    b.ne fail_wh
    smov w1, v0.h[7]
    movz x2, #0xfffe
    movk x2, #0xffff, lsl #16
    cmp x1, x2
    b.eq test_xh
fail_wh:
    orr x19, x19, #4

test_xh:
    // Bit 3: smov x, v0.h[idx]
    smov x1, v0.h[1]
    mov x2, #-32767
    cmp x1, x2
    b.ne fail_xh
    smov x1, v0.h[4]
    movz x2, #0x7ffe
    cmp x1, x2
    b.ne fail_xh
    smov x1, v0.h[7]
    mov x2, #-2
    cmp x1, x2
    b.eq test_xs
fail_xh:
    orr x19, x19, #8

test_xs:
    // Bit 4: smov x, v0.s[idx] (low and high half)
    smov x1, v0.s[1]
    movz x2, #0x0001
    movk x2, #0x8000, lsl #16
    movk x2, #0xffff, lsl #32
    movk x2, #0xffff, lsl #48
    cmp x1, x2
    b.ne fail_xs
    smov x1, v0.s[2]
    movz x2, #0x7ffe
    movk x2, #0x7fff, lsl #16
    cmp x1, x2
    b.ne fail_xs
    smov x1, v0.s[3]
    movz x2, #0xffff
    movk x2, #0xfffe, lsl #16
    movk x2, #0xffff, lsl #32
    movk x2, #0xffff, lsl #48
    cmp x1, x2
    b.eq done
fail_xs:
    orr x19, x19, #16

done:
    cbnz x19, failed
    adrp x1, pass
    add x1, x1, :lo12:pass
    mov x2, #pass_len
    b finish
failed:
    adrp x1, fail
    add x1, x1, :lo12:fail
    mov x2, #fail_len
finish:
    mov x0, #1
    mov x8, #64
    svc #0
    mov x0, x19
    mov x8, #93
    svc #0

.section .rodata
.balign 16
vec_data:
    // bytes [0..3]: 0x80 (-128), 0x7f (+127), 0x01, 0x80 => h[1] = 0x8001 (-32767)
    // bytes [4..7]: 0x01, 0x00, 0x00, 0x80 => s[1] = 0x80000001
    // bytes [8..11]: 0xfe, 0x7f, 0xff, 0x7f => h[4] = 0x7ffe, s[2] = 0x7fff7ffe
    // bytes [12..15]: 0xff, 0xff, 0xfe, 0xff => b[15] = 0xff (-1), h[7] = 0xfffe (-2), s[3] = 0xfffeffff
    .byte 0x80, 0x7f, 0x01, 0x80
    .byte 0x01, 0x00, 0x00, 0x80
    .byte 0xfe, 0x7f, 0xff, 0x7f
    .byte 0xff, 0xff, 0xfe, 0xff
pass: .ascii "ARM64 smov PASS\n"
.equ pass_len, .-pass
fail: .ascii "ARM64 smov FAIL\n"
.equ fail_len, .-fail
