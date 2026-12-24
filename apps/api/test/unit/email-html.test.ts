import { parse, parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { describe, expect, it } from 'vitest';
import { compileContent, renderTemplate, type TemplateValues } from '@inlet/shared/email';
import { compile, context, edition, LINKS, problems, render } from './email-fixtures.js';

const html = (source: string) => edition({ format: 'html', preheader: '', html: source });
const block = (source: string) => edition({ blocks: [{ type: 'html', html: source }] });
const textOf = (node: Tree.Element): string => (node.childNodes[0] as Tree.TextNode).value;
const codes = (value: ReturnType<typeof html>, over = {}) => [...new Set(problems(value, over).map((one) => one.code))];

describe('EM-402: the html format', () => {
  it('sends the document as written, with tags and conditions applied', () => {
    const source = `<!DOCTYPE html><HTML lang=en>
<head><title>{{company}}</title><style>@media (max-width:600px){.a{color:red}}</style></head>
<body class='x'  data-a="1 < 2"><!-- kept -->
<!--[if mso]><noscript><xml><o:x/></xml></noscript><v:roundrect href="{{value.url}}" arcsize="8%"><center>{{first_name}}</center></v:roundrect><![endif]-->
{% if attr.n < 5 %}<p title='Hi {{first_name}}'>Hi {{ first_name | &quot;there&quot; }} &amp; co</p>{% else %}<p>many</p>{% endif %}
<a href='https://a.example/?a=1&amp;b={{first_name}}&amp;c=3' data-x>go</a><a href="{{value.url}}">reset</a><img src="https://a.example/i.png" alt="Boat">
</body></HTML>`;
    const message = render(html(source), { company: 'A&B', first_name: `O'<b>"`, 'attr.n': 3, 'value.url': 'https://a.example/r?x=1&y=2' });
    expect(message.html).toBe(`<!DOCTYPE html><HTML lang=en>
<head><title>A&amp;B</title><style>@media (max-width:600px){.a{color:red}}</style></head>
<body class='x'  data-a="1 < 2"><!-- kept -->
<!--[if mso]><noscript><xml><o:x/></xml></noscript><v:roundrect  href="https://a.example/r?x=1&amp;y=2" arcsize="8%"><center>O&#39;&lt;b&gt;&quot;</center></v:roundrect><![endif]-->
<p title='Hi O&#39;&lt;b&gt;&quot;'>Hi O&#39;&lt;b&gt;&quot; &amp; co</p>
<a  href="https://a.example/?a=1&amp;b=O%27%3Cb%3E%22&amp;c=3" data-x>go</a><a  href="https://a.example/r?x=1&amp;y=2">reset</a><img  src="https://a.example/i.png" alt="Boat">
</body></HTML>`);
    expect(message.text.trim()).toBe(`Hi O'<b>" & co\n\ngo (https://a.example/?a=1&b=O%27%3Cb%3E%22&c=3)reset (https://a.example/r?x=1&y=2)Boat`);
  });

  it.each([
    '<script>alert(1)</script>', '<ScRiPt src=//x>', '<svg><script>1</script></svg>', '<form action="https://a.example"><input></form>', '<button>x</button>', '<iframe src="https://a.example"></iframe>',
    '<img src="https://a.example/i.png" onerror="alert(1)">', '<p ONCLICK=x>', '<a/onclick=x>', '<object data="x">', '<base href="https://evil.example">', '<meta http-equiv="Refresh" content="0;url=x">',
    '<math><mi/></math>', '<template><script>1</script></template>', '<noscript><p></noscript>', '<!--[if mso]><script>1</script><![endif]-->', '<style></style><script></script>', '<title></title><script></script>',
  ])('refuses %s', (source) => {
    expect(codes(html(source))).toContain('html_not_allowed');
  });

  it.each([
    ['<a href="javascript:alert(1)">x</a>', 'link_scheme'], ['<a href="&#106;avascript:alert(1)">x</a>', 'link_scheme'], ['<a href="java&#10;script:alert(1)">x</a>', 'link_scheme'], ['<a href="/path">x</a>', 'link_scheme'],
    ['<img src="data:image/png;base64,x">', 'image_address'], ['<img src="logo.png">', 'image_address'], ['<td background="javascript:x">', 'image_address'],
  ])('refuses the address in %s', (source, code) => {
    expect(codes(html(source))).toEqual([code]);
  });

  it.each([
    ['<p title={{first_name}}>', 'tag_place'], ['<p {{first_name}}>', 'tag_place'], ['<p {{first_name}}="x">', 'tag_place'], ['<!-- {{first_name}} -->', 'tag_place'],
    ['<style>.a{color:{{attr.c}}}</style>', 'tag_place'], ['<p style="color:{{attr.c}}">', 'tag_place'], ['<img srcset="{{attr.c}} 2x">', 'tag_place'], ['<p title="a" title="{{first_name}}">', 'tag_place'], ['<p title="{{first_name}}', 'tag_place'],
    ['</p {{first_name}}>', 'tag_place'], ['{% if tag %}<p title="{% endif %}">', 'condition_syntax'], ['<title>{% if tag %}</title>{% endif %}', 'condition_syntax'],
    ['<a href="https://a.example/{% if tag %}x{% endif %}">', 'link_syntax'],
  ])('refuses a tag where its value could not be made safe: %s', (source, code) => {
    expect(codes(html(source))).toContain(code);
  });

  // What looks quoted and is not: a name that begins with =, and a space that is not one of HTML's.
  it.each(['<p ="{{first_name}}">', "<p ='{{first_name}}'>", '<p title="a"="{{first_name}}">', '<p title=\u00a0"{{first_name}}">', '<p title=\ufeff"{{first_name}}">', '<p title=\u000b"{{first_name}}">'])('refuses a tag outside a value a browser would read as quoted: %j', (source) => {
    expect(codes(html(`${source}x</p>`))).toEqual(['tag_place']);
    expect(problems(block(`${source}x</p>`))).not.toEqual([]);
  });

  it('keeps a bare < as text, whatever the tag after it holds', () => {
    expect(render(html('<p>1 <{{first_name}}></p>'), { first_name: 'script' }).html).toBe('<p>1 &lt;script></p>');
  });

  it.each(['<p>x</p><a title="', "<i title='", '<img src="https://a.example/i.png" ', '<p>x</p', '<!--[if mso]><a title="<![endif]--><p title="{{first_name}}">x</p>'])('refuses a tag that never ends, since it takes what follows into itself: %s', (source) => {
    expect(codes(html(source))).toEqual(['html_unbalanced']);
  });

  it.each([['&', 'lt;b'], ['&#', '60;'], ['&l', 't;b']])('keeps a bare %s as text, whatever the tag after it holds', (written, value) => {
    const [p] = parseFragment(render(html(`<p title="R${written}{{first_name}}">R${written}{{first_name}}</p>`), { first_name: value }).html!).childNodes as Tree.Element[];
    expect([p!.attrs[0]!.value, textOf(p!)]).toEqual([`R${written}${value}`, `R${written}${value}`]);
  });

  it('leaves the entities an author wrote, closed or not', () => {
    expect(render(html('<p>&nbsp{{first_name}} &amp;{{first_name}}</p>'), { first_name: 'x' }).html).toBe('<p>&nbspx &amp;x</p>');
  });

  it('gives lines and columns of the source', () => {
    expect(problems(html('<p>\n  <b onclick="x">a</b>\n  {{nope}}</p>'))).toEqual([
      expect.objectContaining({ path: 'html', line: 3, column: 5, code: 'unknown_tag' }), expect.objectContaining({ path: 'html', line: 2, column: 6, code: 'html_not_allowed' }),
    ]);
  });

  it('lets no choice of branches or values make what it refuses', () => {
    // Random documents of awkward pieces: whatever compiles must render to a document a browser finds harmless.
    const pieces = [
      '<', '>', '</', '<p>', '</p>', '<p title="', '"', "'", '<a href="https://a.example/', '<a href="', '">x</a>', '{{first_name}}', '{{attr.url}}', '{% if tag %}', '{% else %}', '{% endif %}', '<title>', '</title>',
      '<style>', '</style>', '<!--', '-->', '--', '<!--[if mso]>', '<![endif]-->', 'script', 'script>', 'img src=x onerror=alert(1)>', ' onclick="x"', '&lt;', '&', '=', ' ', '/', '<b>', '</b>', '<p {{first_name}}="', '<p {{first_name}}', ' {{first_name}}="x">', '<img src="https://a.example/i.png"', '<![CDATA[', ']]>',
      "<p ='", '<p title=', '\u00a0',
    ];
    const values: TemplateValues[] = [{ first_name: 'script', 'attr.url': 'https://a.example' }, { first_name: 'script src=x>', tag: ['a'], 'attr.url': 'javascript:x' }, { first_name: '', 'attr.url': 'https://a.example/"onclick="x' }, { first_name: 'onclick' }, { first_name: ' onclick=x ' }, { first_name: '/title><script>', tag: ['a'], 'attr.url': '' }];
    let state = 7;
    const next = (max: number) => (state = (Math.imul(state, 48271) >>> 0) % 2147483647) % max;
    let compiled = 0;
    for (let round = 0; round < 15_000; round += 1) {
      const source = Array.from({ length: 1 + next(9) }, () => pieces[next(pieces.length)]).join('');
      const result = compileContent(html(source), context({ kind: 'marketing' }));
      if (!result.ok) continue;
      compiled += 1;
      for (const one of values) {
        const message = renderTemplate(result.template, one);
        if (!message.ok) continue;
        const walk = (node: Tree.ParentNode): void => node.childNodes.forEach((child) => {
          if (!('tagName' in child)) return;
          expect(['script', 'form', 'iframe'], `${source}\n${message.message.html}`).not.toContain(child.tagName);
          expect(child.attrs.filter((attr) => attr.name.startsWith('on')), `${source}\n${message.message.html}`).toEqual([]);
          walk(child);
        });
        walk(parse(message.message.html!));
      }
    }
    expect(compiled).toBeGreaterThan(2_000);
  });

  it('takes the text of the document and not what it hides', () => {
    const source = '<html><head><title>t</title></head><body><div style="display:none">pre<div>&#8203;</div></div><h1>Title</h1>\n  <p>One\n two<br>three</p><ul><li>a</li><li>b <a href="https://a.example">c</a></li></ul>{% if tag %}<p>x</p>{% endif %}<hr></body></html>';
    expect(render(html(source), { tag: ['t'] }).text.trim()).toBe('Title\n\nOne two\nthree\n\n- a\n- b c (https://a.example)\n\nx');
  });

  it('counts its links, and leaves those marked data-untracked alone', () => {
    expect(compile(html('<link href="https://a.example/f.css"><a href="https://a.example/1">a</a><a href="https://a.example/2" data-untracked>b</a><a href="{{unsubscribe_url}}">c</a>'), { kind: 'marketing' }).links).toEqual([
      { address: 'https://a.example/1', trackable: true }, { address: 'https://a.example/2', trackable: false }, { address: '{{unsubscribe_url}}', trackable: false },
    ]);
  });
});

describe('EM-403: the raw HTML block', () => {
  it('takes the safe subset as written', () => {
    const source = '<table width="100%" cellpadding="4"><tbody><tr><td style="color:#C2410C; padding:4px 8px" align="right"><a href="https://a.example" target="_blank">{{first_name}}</a></td></tr>{% if tag %}<tr><td>vip</td></tr>{% endif %}</tbody></table>';
    expect(problems(block(source))).toEqual([]);
    const message = render(block(source), { first_name: 'A<b>' });
    expect(message.html).toContain('<td style="color:#C2410C; padding:4px 8px" align="right"><a  href="https://a.example" target="_blank">A&lt;b&gt;</a></td></tr></tbody></table>');
  });

  it.each([
    '<style>p{}</style>', '<link rel="stylesheet" href="https://a.example/x.css">', '<meta charset="utf-8">', '<video></video>', '<p class="i-bg">x</p>', '<p id="x">x</p>', '<!-- x -->', '<!doctype html>', '<body>', '<p onclick="x">x</p>', '<svg></svg>',
    '<p style="background:url(https://a.example/x)">x</p>', '<p style="position:fixed">x</p>', '<p style="color:expression(alert(1))">x</p>', '<p style="color:\\75rl(x)">x</p>', '<p style="width:1px/**/">x</p>', '<p style="color:red;behavior:x">x</p>', '<p style="color:u&#114;l(x)">x</p>', '<p style="margin-bottom:-900px">over the footer</p>',
  ])('refuses %s', (source) => {
    expect(codes(block(source))).toContain('html_not_allowed');
  });

  it.each(['</td></tr></table>', '<div>', '<b><i></b></i>', '<td>x</td>', '<table><td>x</td></table>', '{% if tag %}<div>{% endif %}</div>', '<div>{% if tag %}</div><div>{% endif %}</div>', '<p></div></p>'])('refuses what would break out of its place: %s', (source) => {
    expect(codes(block(source))).toContain('html_unbalanced');
  });

  it.each(['<p>x</p><a title="', "<i title='", '<img src="https://a.example/i.png" ', '<p>x</p></p ', 'x <b'])('refuses a tag it does not end, which would take the message after it as attributes: %s', (source) => {
    expect(codes(block(source))).toEqual(['html_unbalanced']);
    // Two such blocks once made an attribute of a value.
    expect(codes(edition({ blocks: [{ type: 'html', html: source }, { type: 'html', html: "<p title='{{first_name}}'>x</p>" }] }))).toEqual(['html_unbalanced']);
  });

  it('refuses an attribute written twice, whose second value nothing checked', () => {
    expect(codes(block('<a href="https://a.example" href="javascript:alert(1)">x</a>'))).toEqual(['html_not_allowed']);
    expect(codes(block('<p style="color:red" STYLE="position:fixed">x</p>'))).toEqual(['html_not_allowed']);
  });

  it('reads hostile HTML in time proportional to its length', () => {
    for (const unit of ['<', '<a ', '<p>', '<!--', '&', '<p title="', '{{first_name}}', '<{{first_name}}', '<b></b>', 'a ', '<a href="https://a.example">x</a>']) {
      const started = performance.now();
      compileContent(block(unit.repeat(Math.floor(200_000 / unit.length))), context());
      expect(performance.now() - started, unit).toBeLessThan(2_000);
    }
  });
});

it('keeps a link whose value is refused as text, attributes apart', () => {
  const message = render(html('<a href="{{attr.url}}"title="t">x</a>'), { 'attr.url': 'http://a.example', ...LINKS }, { kind: 'marketing' });
  expect(message.html).toBe('<a  title="t">x</a>');
});
