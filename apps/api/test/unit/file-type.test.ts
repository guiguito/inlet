import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { cleanName, isExecutable } from '../../src/services/email/attachments.js';
import { typeOf } from '../../src/services/support/files.js';
import { docx, ole, PDF, PROGRAM, zip } from '../setup/files.js';
import { animatedGif, animatedPng, jpeg, png, webp } from '../setup/images.js';

/** What a file is, by its bytes alone (SU-060): nothing says a type that they do not have. */

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

describe('the type of a file', () => {
  it('knows the images', async () => {
    expect(typeOf(await png(4, 4))).toBe('image/png');
    expect(typeOf(animatedPng())).toBe('image/png');
    expect(typeOf(await jpeg(4, 4))).toBe('image/jpeg');
    expect(typeOf(await webp(4, 4))).toBe('image/webp');
    expect(typeOf(await animatedGif())).toBe('image/gif');
    expect(typeOf(await sharp(await png(4, 4)).tiff().toBuffer())).toBe('image/tiff');
    expect(typeOf(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(12)]))).toBe('image/heic');
    expect(typeOf(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)]))).toBeNull();
  });

  it('knows PDF, ZIP and the office formats', () => {
    expect(typeOf(PDF)).toBe('application/pdf');
    expect(typeOf(zip({ 'a.txt': 'a' }))).toBe('application/zip');
    expect(typeOf(zip({ 'a.txt': 'a' }, 'made by hand'))).toBe('application/zip');
    expect(typeOf(docx())).toBe(DOCX);
    expect(typeOf(zip({ '[Content_Types].xml': '', 'xl/workbook.xml': '' }))).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(typeOf(zip({ '[Content_Types].xml': '', 'ppt/presentation.xml': '' }))).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation');
    expect(typeOf(zip({ mimetype: 'application/vnd.oasis.opendocument.text', 'content.xml': '' }))).toBe('application/vnd.oasis.opendocument.text');
    expect(typeOf(ole('WordDocument'))).toBe('application/msword');
    expect(typeOf(ole('Other', 'Workbook'))).toBe('application/vnd.ms-excel');
    expect(typeOf(ole('PowerPoint Document'))).toBe('application/vnd.ms-powerpoint');
  });

  it('says that a document holds macros, whatever its name', () => {
    expect(typeOf(docx({ 'word/vbaProject.bin': 'x' }))).toBe('application/vnd.ms-word.document.macroEnabled.12');
  });

  it('says it by the types its parts are given, wherever they stand, and nothing where those cannot be read', () => {
    const word = (types: string) => zip({ '[Content_Types].xml': types, 'word/document.xml': '', 'word/other.bin': '' });
    const macros = 'application/vnd.ms-word.document.macroEnabled.12';
    expect(typeOf(word('<Override PartName="/word/other.bin" ContentType="application/vnd.ms-office.vbaProject"/>'))).toBe(macros);
    expect(typeOf(word('<Override PartName="/word/document.xml" ContentType="application/vnd.ms-word.document.MACROENABLED.main+xml"/>'))).toBe(macros);
    expect(typeOf(zip({ '[Content_Types].xml': '<Override ContentType="application/vnd.ms-excel.macrosheet+xml"/>', 'xl/workbook.xml': '' }))).toBe('application/vnd.ms-excel.sheet.macroEnabled.12');
    // A name written in numbers is read by Office all the same.
    expect(typeOf(word('<Override ContentType="application/vnd.ms-office.vba&#80;roject"/>'))).toBeNull();
    expect(typeOf(word('x'.repeat(1_100_000)))).toBeNull();
  });

  it('knows text, and says no more of it: HTML, SVG and a script are text', () => {
    for (const text of ['a;b\r\n1;2\r\n', '\uFEFFé', '<!doctype html><script>alert(1)</script>', '<svg xmlns="http://www.w3.org/2000/svg"/>']) expect(typeOf(Buffer.from(text))).toBe('text/plain');
  });

  it('says of anything else that it does not know', () => {
    for (const bytes of [Buffer.alloc(0), Buffer.from([0, 1, 2, 3]), Buffer.from('caf\xe9', 'latin1'), PROGRAM, ole('Table', 'Other')]) expect(typeOf(bytes)).toBeNull();
  });

  it('is not deceived by what is cut short, or by numbers that lead nowhere or in a circle', () => {
    for (const whole of [docx(), ole('WordDocument'), zip({ mimetype: 'application/vnd.oasis.opendocument.text' })]) {
      for (let end = 0; end < whole.length; end += 7) expect(() => typeOf(whole.subarray(0, end))).not.toThrow();
      // The file is whole, and any one byte of it is another.
      for (let at = 8; at < whole.length; at += 3) {
        const broken = Buffer.from(whole);
        broken[at] = 0xff;
        expect(() => typeOf(broken)).not.toThrow();
      }
    }
    const circle = ole('Other');
    circle.writeUInt32LE(1, 516);
    expect(typeOf(circle)).toBeNull();
    // Without its directory it is no archive that anything opens.
    expect(typeOf(Buffer.from('PK\x03\x04 and nothing'))).toBeNull();
  });
});

describe('a program', () => {
  const is = (filename: string, content = Buffer.from('text'), contentType = 'application/octet-stream') => isExecutable({ filename, contentType, content });
  it('is known by its name, its type or its bytes', () => {
    expect(is('invoice.pdf', PROGRAM)).toBe(true);
    expect(is('run.sh.txt', Buffer.from('#!/bin/sh\n'))).toBe(true);
    for (const name of ['a.exe', 'invoice.pdf.EXE', 'a.exe. .', 'a.ex\u200Be', `${'a'.repeat(300)}.scr`, 'x\u202Efdp.js']) expect([name, is(name)]).toEqual([name, true]);
    expect(is('a', Buffer.from('text'), 'Application/X-MSDownload')).toBe(true);
    for (const name of ['invoice.pdf', 'exe', 'a.exe.pdf']) expect([name, is(name)]).toEqual([name, false]);
  });

  it('is known by the name that is left of a long one, which keeps its end', () => {
    const letters = 'a'.repeat(197);
    expect(cleanName(`${letters}.js.txt`)).toBe(`${'a'.repeat(196)}.txt`);
    expect(cleanName(`${'é'.repeat(300)}.pdf`)).toBe(`${'é'.repeat(196)}.pdf`);
    expect(cleanName(`${letters}. ${'b'.repeat(50)}`)).toBe(`${letters}. b`);
    // What stands after its last point is no extension.
    expect(cleanName(`${letters}.js.${'x'.repeat(40)}`)).toBe(`${letters}.js`);
    expect(is(`${letters}.js.${'x'.repeat(40)}`)).toBe(true);
    expect(is(`${letters}.js.txt`)).toBe(false);
  });

  it('is what Windows, macOS and Linux install or run when it is opened', () => {
    for (const end of 'pkg command desktop deb rpm appref-ms application settingcontent-ms library-ms msu py terminal workflow appimage run xbap'.split(' ')) expect([end, is(`a.${end}`)]).toEqual([end, true]);
  });
});
