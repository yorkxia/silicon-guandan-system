/* ══════════════════════════════════════════════════════════════
 * GDCard —— 高清矢量扑克牌渲染器（左上点数+小花色，右下大花色）
 * 统一供 4 人 / 6 人大屏使用。
 *   GDCard.faceSVG(code, level) → 正面牌 SVG 字符串
 *   GDCard.backSVG()      → 牌背 SVG 字符串
 * code: 'S3' 'HT'(10) 'DA' 'CK' 'BJ'(大王) 'LJ'(小王)
 * viewBox 固定 0 0 240 314（宽:高 = 1:1.31），由外层 width/height 决定实际尺寸。
 * ════════════════════════════════════════════════════════════════ */
(function (global) {
  'use strict';

  var W = 240, H = 314;
  var RED = '#B8231D', BLACK = '#121212', GOLD = '#E0A100', RANKS = '23456789TJQKA';   // 红取自采样；黑加深更醒目

  /* 四种花色矢量路径（100×100 视框，居中约 50,50）*/
  var SUIT_PATH = {
    S: 'M50 6 C60 30 92 40 92 62 C92 78 78 85 66 82 C60 80 55 75 53 69 C54 80 58 88 66 96 L34 96 C42 88 46 80 47 69 C45 75 40 80 34 82 C22 85 8 78 8 62 C8 40 40 30 50 6 Z',
    H: 'M50 92 C16 66 8 46 8 32 C8 16 20 8 32 8 C42 8 49 15 50 25 C51 15 58 8 68 8 C80 8 92 16 92 32 C92 46 84 66 50 92 Z',
    D: 'M50 4 L88 50 L50 96 L12 50 Z',
    C: 'M50 6 C62 6 71 15 71 27 C71 33 68 38 64 42 C71 37 80 37 86 43 C94 51 93 63 85 70 C78 76 67 74 60 68 C56 65 54 61 53 56 C54 68 58 80 66 96 L34 96 C42 80 46 68 47 56 C46 61 44 65 40 68 C33 74 22 76 15 70 C7 63 6 51 14 43 C20 37 29 37 36 42 C32 38 29 33 29 27 C29 15 38 6 50 6 Z'
  };

  function colorOf(suit) { return (suit === 'H' || suit === 'D') ? RED : BLACK; }

  /* 一枚花色符号：把 100×100 路径缩放到 size，放到 (cx,cy) */
  function pip(suit, cx, cy, size, color) {
    var s = size / 100;
    var t = 'translate(' + cx + ',' + cy + ') scale(' + s + ') translate(-50,-50)';
    return '<path d="' + SUIT_PATH[suit] + '" fill="' + color + '" transform="' + t + '"/>';
  }

  /* 点数/字母的矢量轮廓 [宽, 路径]，高 100、左上角对齐。瘦高有衬线，各种手机显示完全一致，不依赖系统字体。
     轮廓取自开源字体 Roboto Serif（SIL Open Font License 1.1）*/
  var GLYPH = {
    '0': [73, 'M37 101Q26 101 18 96Q9 90 5 78Q0 67 0 50Q0 33 5 22Q9 10 18 4Q26 -1 37 -1Q48 -1 56 4Q64 10 69 22Q73 33 73 50Q73 67 69 78Q64 90 56 96Q48 101 37 101ZM37 91Q39 91 42 90Q44 89 45 86Q47 83 48 78Q49 74 50 67Q50 60 50 50Q50 40 50 33Q49 26 48 22Q47 17 45 14Q44 11 42 10Q39 9 37 9Q34 9 32 10Q30 11 28 14Q26 17 25 22Q24 26 24 33Q23 40 23 50Q23 60 24 67Q24 74 25 78Q26 83 28 86Q30 89 32 90Q34 91 37 91Z'],
    '1': [60, 'M43 85Q43 88 45 89Q46 90 49 91Q52 91 57 91H60V100H3V91H7Q11 91 14 91Q17 90 19 89Q20 88 20 85V11L22 9Q21 14 18 18Q15 21 10 22Q6 24 0 24V11Q5 11 9 10Q13 9 16 8Q18 7 21 5Q23 3 24 0L43 0Z'],
    '2': [65, 'M40 84H7Q7 85 7 86Q7 87 8 87Q8 88 8 88Q18 82 26 76Q34 70 41 64Q48 59 53 52Q57 46 60 40Q63 33 63 26Q63 17 59 11Q55 5 48 2Q41 -1 31 -1Q24 -1 19 0Q13 2 9 4Q4 7 2 10V26H19V9Q19 9 18 10Q17 10 17 11Q17 12 16 14Q16 15 17 16Q18 14 20 12Q21 11 24 10Q26 9 29 9Q33 9 35 11Q38 12 39 16Q40 20 40 26Q40 33 39 39Q37 45 33 50Q30 56 25 61Q20 66 14 71Q8 76 0 82V100H65V69H55L54 77Q54 80 52 82Q51 83 48 84Q45 84 40 84Z'],
    '3': [69, 'M32 46 36 49 36 44 30 48Q38 48 44 46Q51 45 56 41Q60 38 63 34Q66 29 66 23Q66 15 62 10Q58 4 51 1Q45 -1 36 -1Q30 -1 24 0Q19 2 15 4Q10 6 7 9V25H25V8Q24 8 23 9Q22 9 22 11Q22 12 22 13Q22 15 22 16Q23 14 25 12Q26 10 29 10Q31 9 34 9Q37 9 39 10Q42 12 43 15Q44 18 44 24Q44 30 42 34Q41 39 37 40Q34 42 28 42H22V52H30Q36 52 40 54Q43 57 45 61Q47 65 47 71Q47 78 45 82Q43 87 39 89Q35 91 30 91Q24 91 20 88Q16 86 14 81Q11 77 10 72L0 77Q2 85 7 90Q11 95 17 98Q24 101 34 101Q41 101 48 99Q54 97 59 94Q64 90 66 84Q69 79 69 72Q69 66 67 61Q64 56 60 53Q56 50 49 48Q42 46 32 46Z'],
    '4': [75, 'M27 100V91H31Q33 91 35 91Q36 90 37 89Q38 88 38 87V8L40 0H60V87Q60 88 61 89Q62 90 63 91Q65 91 67 91H70V100ZM0 74V58L36 0H44L42 8L6 67L6 59H75V74Z'],
    '5': [67, 'M33 101Q44 101 51 97Q59 93 63 85Q67 78 67 66Q67 57 64 50Q61 42 54 38Q48 34 38 34Q32 34 28 36Q24 37 21 40Q17 43 15 47Q16 48 16 48Q17 48 18 48Q18 48 19 47V3L16 16H59L61 0H8V55H17Q19 51 21 49Q23 47 25 46Q28 44 31 44Q35 44 37 46Q40 47 42 50Q43 52 44 57Q45 61 45 67Q45 75 43 81Q42 86 38 88Q34 91 29 91Q24 91 21 89Q17 86 14 82Q12 79 10 73L0 79Q2 86 6 91Q11 96 17 99Q23 101 33 101Z'],
    '6': [68, 'M57 6 56 -4Q44 -2 33 3Q23 9 16 17Q8 25 4 36Q0 46 0 59Q0 70 3 78Q5 86 10 91Q14 96 21 99Q27 101 35 101Q44 101 52 97Q59 93 63 86Q68 78 67 67Q67 57 64 51Q61 44 55 40Q49 36 41 36Q34 36 30 39Q25 41 22 45Q20 49 18 53L20 61Q21 57 24 53Q26 50 29 48Q32 46 35 46Q38 46 40 47Q42 49 43 51Q44 54 45 58Q45 62 45 68Q45 76 44 81Q43 87 41 89Q38 91 35 91Q32 91 30 90Q27 89 26 85Q24 82 23 76Q22 70 22 62Q22 51 24 43Q25 35 28 29Q31 22 35 18Q40 13 45 10Q51 7 57 6Z'],
    '7': [61, 'M22 16H56L53 13Q49 17 44 23Q39 29 34 37Q29 45 24 55Q20 65 17 76Q15 87 14 100H36Q36 86 37 76Q38 65 40 57Q42 49 45 42Q48 35 52 28Q56 22 61 15V0H0V33H9L10 22Q10 20 10 19Q11 18 13 17Q14 16 16 16Q19 16 22 16Z'],
    '8': [70, 'M35 91Q39 91 42 89Q45 87 46 83Q47 79 47 72Q47 66 47 62Q46 59 44 56Q43 54 40 53Q38 52 35 52Q32 52 30 53Q28 54 26 56Q24 59 24 62Q23 66 23 72Q23 79 24 83Q26 87 28 89Q31 91 35 91ZM35 42Q39 42 41 40Q43 39 44 35Q46 32 46 26Q46 19 44 16Q43 12 41 11Q39 9 35 9Q32 9 29 11Q27 12 26 16Q25 19 25 26Q25 32 26 35Q27 39 29 40Q32 42 35 42ZM35 -1Q45 -1 52 2Q59 5 62 10Q66 16 66 24Q66 31 63 36Q61 41 55 44Q50 47 43 48L47 45L47 49L43 45Q51 47 57 50Q64 54 67 59Q70 65 70 72Q70 81 66 88Q62 94 54 98Q46 101 35 101Q24 101 16 98Q9 94 4 88Q0 81 0 72Q0 65 3 59Q7 54 13 50Q19 47 27 45L23 49L23 45L27 48Q20 47 15 44Q10 41 7 36Q4 31 4 24Q4 16 8 10Q12 5 19 2Q26 -1 35 -1Z'],
    '9': [68, 'M7 92 9 102Q22 101 33 96Q44 91 52 84Q60 76 64 65Q68 55 68 42Q68 30 65 22Q63 14 58 9Q54 4 48 1Q41 -1 33 -1Q24 -1 16 3Q9 6 4 14Q0 21 0 31Q0 41 4 47Q7 54 13 58Q19 61 27 61Q33 61 38 59Q42 56 45 53Q48 49 49 44L48 36Q46 41 44 44Q42 48 39 49Q36 51 33 51Q29 51 27 49Q24 47 23 42Q22 37 22 30Q22 22 23 18Q25 13 27 11Q30 9 33 9Q36 9 39 10Q41 11 42 15Q44 18 45 24Q46 30 46 39Q46 49 44 57Q42 66 39 72Q36 78 31 82Q27 86 21 89Q15 91 7 92Z'],
    'A': [86, 'M19 58H53L53 67H19ZM33 7 37 12 17 89Q17 89 18 90Q19 91 21 91Q22 91 24 91H26V100H0V91H1Q3 91 5 90Q6 89 7 86L30 0H56L80 88Q80 90 82 91Q83 91 86 91H86V100H46V91H48Q50 91 51 91Q53 91 54 91Q55 90 55 90Z'],
    'J': [69, 'M26 0H69V9H68Q65 9 63 10Q61 11 61 13V69Q61 78 59 84Q57 90 52 94Q48 98 42 100Q36 101 28 101Q22 101 16 100Q11 99 7 97Q3 94 0 92V73H19V91Q17 91 16 90Q14 89 14 87Q13 86 13 86Q14 85 15 85Q16 86 17 88Q19 89 21 90Q23 91 26 91Q29 91 32 89Q34 88 35 84Q36 80 36 73V13Q36 11 35 10Q34 9 33 9Q31 9 29 9H26Z'],
    'Q': [88, 'M38 99 49 98Q49 103 51 105Q53 108 57 109Q60 111 65 111Q69 111 72 110Q75 110 78 109Q81 108 83 107V125Q80 126 76 127Q71 128 67 128Q57 128 51 125Q44 122 41 115Q38 109 38 99ZM44 101Q34 101 26 98Q18 94 12 88Q6 81 3 72Q0 62 0 50Q0 38 3 28Q6 19 12 12Q18 6 26 2Q34 -1 44 -1Q54 -1 62 2Q70 6 76 12Q82 19 85 28Q88 38 88 50Q88 62 85 72Q82 81 76 88Q70 94 62 98Q54 101 44 101ZM44 91Q48 91 52 88Q55 86 57 81Q60 76 61 69Q62 61 62 50Q62 39 61 31Q60 24 57 19Q55 14 52 12Q48 9 44 9Q40 9 36 12Q33 14 31 19Q28 24 27 31Q26 39 26 50Q26 61 27 69Q28 76 31 81Q33 86 36 88Q40 91 44 91Z'],
    'K': [91, 'M0 100V91H1Q4 91 6 90Q8 89 8 87V13Q8 11 6 10Q4 9 1 9H0V0H42V9H41Q39 9 38 9Q37 9 36 9Q34 9 34 10Q33 10 33 10V90Q33 90 34 90Q34 91 35 91Q36 91 38 91Q39 91 40 91H41V100ZM49 100V91H50Q52 91 53 91Q55 91 56 91Q57 90 57 90L37 52V49L66 10Q66 10 64 9Q63 9 62 9Q60 9 58 9H56V0H87V9H85Q83 9 81 9Q79 10 78 11Q77 12 75 14L51 46L55 35L83 87Q84 89 85 90Q86 91 87 91Q88 91 90 91H91V100Z'],
    'O': [88, 'M44 101Q34 101 26 98Q18 94 12 88Q6 81 3 72Q0 62 0 50Q0 38 3 28Q6 19 12 12Q18 6 26 2Q34 -1 44 -1Q54 -1 62 2Q70 6 76 12Q82 19 85 28Q88 38 88 50Q88 62 85 72Q82 81 76 88Q70 94 62 98Q54 101 44 101ZM44 91Q48 91 52 88Q55 86 57 81Q60 76 61 69Q62 61 62 50Q62 39 61 31Q60 24 57 19Q55 14 52 12Q48 9 44 9Q40 9 36 12Q33 14 31 19Q28 24 27 31Q26 39 26 50Q26 61 27 69Q28 76 31 81Q33 86 36 88Q40 91 44 91Z'],
    'E': [71, 'M71 69V100H0V91H1Q4 91 6 90Q8 89 8 86V14Q8 11 6 10Q4 9 1 9H0V0H69V28H58L57 18Q57 15 55 13Q54 11 51 11Q48 10 44 10H33V90H45Q49 90 51 90Q54 89 55 88Q57 87 58 86Q59 84 59 82L60 69ZM30 44Q34 44 39 44Q44 44 49 43Q53 43 58 43V55Q53 55 49 54Q44 54 39 54Q35 53 30 53Z'],
    'R': [86, 'M41 55 57 100H86V91H85Q83 91 82 91Q81 91 80 90Q80 89 79 88L65 51ZM33 90V10H41Q46 10 48 12Q51 14 53 18Q54 22 54 29Q54 36 53 40Q51 45 48 47Q45 49 41 49H30V59H44Q45 59 47 58Q48 58 50 58Q51 57 53 57Q62 56 68 52Q74 49 77 43Q80 37 80 29Q80 19 76 13Q72 7 65 3Q57 0 46 0H0V9H1Q4 9 6 10Q8 11 8 13V87Q8 89 6 90Q4 91 1 91H0V100H41V91H39Q38 91 37 91Q36 91 35 91Q34 91 34 90Q33 90 33 90Z']
  };
  /* 把一串字符画在 (x,y) 起、高 h 处；maxW 超宽则横向压窄 */
  function glyphs(txt, x, y, h, maxW, color) {
    var k = h / 100, gap = 5, w = -gap, i;
    for (i = 0; i < txt.length; i++) w += GLYPH[txt[i]][0] + gap;
    var kx = Math.min(k, maxW / w), out = '', cx = 0;
    for (i = 0; i < txt.length; i++) {
      out += '<path transform="translate(' + cx + ',0)" d="' + GLYPH[txt[i]][1] + '"/>';
      cx += GLYPH[txt[i]][0] + gap;
    }
    return '<g fill="' + color + '" transform="translate(' + x + ',' + y + ') scale(' + kx.toFixed(3) + ',' + k.toFixed(3) + ')">' + out + '</g>';
  }

  /* 左上角：点数 + 小花色。逢人配(红桃级牌)的花色为金色 */
  function corner(rankTxt, suit, color, suitColor) {
    return glyphs(rankTxt, 16, 15, rankTxt === 'Q' ? 78 : 84, rankTxt.length > 1 ? 88 : 80, color) + pip(suit, 139, 58, 62, suitColor);
  }

  /* 级牌标记：右上角绿色斜角 + "级" */
  var LEVEL_TAG = '<path d="M118 0 L240 0 L240 106 Z" fill="#2FA35A"/>' +
    '<text x="203" y="55" font-family="\'PingFang SC\',\'Microsoft YaHei\',sans-serif" font-weight="800" font-size="50" fill="#fff" text-anchor="middle">级</text>';

  /* 王牌：左侧竖排 JOKER，右侧小丑帽，底部大王/小王（大王彩色，小王黑灰）*/
  function joker(big) {
    var color = big ? RED : BLACK, i, s = '';
    for (i = 0; i < 5; i++) s += glyphs('JOKER'[i], 16, 14 + i * 58, 50, 44, color);
    var c1 = big ? '#D8342B' : '#3A3F47', c2 = big ? '#F2B21B' : '#8B929C', c3 = big ? '#2E7BE0' : '#5D646E';
    s += '<g stroke="#fff" stroke-width="3" stroke-linejoin="round">' +
      '<path d="M98 170 C84 128 80 100 92 78 C112 84 128 110 134 170 Z" fill="' + c1 + '"/>' +
      '<path d="M208 170 C222 128 226 100 214 78 C194 84 178 110 172 170 Z" fill="' + c3 + '"/>' +
      '<path d="M118 170 C122 120 134 80 153 52 C172 80 184 120 188 170 Z" fill="' + c2 + '"/>' +
      '<rect x="92" y="164" width="122" height="24" rx="12" fill="' + c1 + '"/>' +
      '<circle cx="91" cy="72" r="12" fill="' + c2 + '"/><circle cx="215" cy="72" r="12" fill="' + c2 + '"/>' +
      '<circle cx="153" cy="44" r="13" fill="' + c1 + '"/></g>';
    return s + '<text x="153" y="266" font-family="\'PingFang SC\',\'Microsoft YaHei\',sans-serif" font-weight="900" ' +
      'font-size="58" fill="' + color + '" text-anchor="middle">' + (big ? '大王' : '小王') + '</text>';
  }

  function shell(inner) {
    /* 牌面底色用「纯白实心」而非 SVG 渐变：老旧鸿蒙/安卓 webview 无法解析
       fill="url(#渐变)" 会回退成黑色，导致整张牌发黑发紫看不清牌型。纯白最兼容。*/
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" xmlns="http://www.w3.org/2000/svg" ' +
      'style="display:block;width:100%;height:100%;background:#ffffff" preserveAspectRatio="xMidYMid meet">' +
      inner + '<rect x="1.5" y="1.5" width="' + (W - 3) + '" height="' + (H - 3) + '" rx="22" ry="22" ' +
      'fill="none" stroke="#b4bbc6" stroke-width="3"/></svg>';
  }

  /* level=本局级牌点数(2-14，可省略)：是级牌则加"级"角标 */
  function faceSVG(code, level) {
    if (code === 'BJ') return shell(joker(true));
    if (code === 'LJ') return shell(joker(false));
    var suit = code[0], rank = code.slice(1);
    var color = colorOf(suit);
    var rankTxt = rank === 'T' ? '10' : rank;
    var isLevel = !!level && RANKS.indexOf(rank) + 2 === level;
    var suitColor = isLevel && suit === 'H' ? GOLD : color;
    return shell((isLevel ? LEVEL_TAG : '') + corner(rankTxt, suit, color, suitColor) + pip(suit, 166, 232, 118, suitColor));
  }

  function backSVG() {
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" xmlns="http://www.w3.org/2000/svg" ' +
      'style="display:block;width:100%;height:100%;background:#1c4a90" preserveAspectRatio="xMidYMid meet">' +
      '<defs><linearGradient id="gdcb" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0" stop-color="#2a5db0"/><stop offset="1" stop-color="#123a7a"/></linearGradient>' +
      '<pattern id="gdcbp" width="26" height="26" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">' +
      '<rect width="26" height="26" fill="none"/><circle cx="13" cy="13" r="4" fill="rgba(255,255,255,.16)"/></pattern></defs>' +
      '<rect x="1.5" y="1.5" width="' + (W - 3) + '" height="' + (H - 3) + '" rx="18" fill="url(#gdcb)" stroke="#fff" stroke-width="4"/>' +
      '<rect x="14" y="14" width="' + (W - 28) + '" height="' + (H - 28) + '" rx="10" fill="url(#gdcbp)" stroke="rgba(255,255,255,.4)" stroke-width="2"/>' +
      '<text x="120" y="172" font-family="\'PingFang SC\',sans-serif" font-weight="900" font-size="40" fill="rgba(255,255,255,.85)" text-anchor="middle">掼蛋</text>' +
      '</svg>';
  }

  global.GDCard = { faceSVG: faceSVG, backSVG: backSVG, RED: RED, BLACK: BLACK };
})(typeof window !== 'undefined' ? window : this);
