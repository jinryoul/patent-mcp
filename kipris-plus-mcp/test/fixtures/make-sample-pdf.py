import sys
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
mode, out = sys.argv[1], sys.argv[2]
if mode == 'ttf':
    pdfmetrics.registerFont(TTFont('K', '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc', subfontIndex=0)); font='K'
else:
    pdfmetrics.registerFont(UnicodeCIDFont('HYSMyeongJo-Medium')); font='HYSMyeongJo-Medium'
lines = """(19) 대한민국특허청(KR)
(12) 공개특허공보(A)
(11) 공개번호 10-2023-0012345
(43) 공개일자 2023년01월26일
(21) 출원번호 10-2021-0094567
(54) 발명의 명칭 세라믹 코팅 분리막 및 이를 포함하는 이차전지
(57) 요 약
본 발명은 다공성 기재와 세라믹 코팅층을 포함하는 분리막에 관한 것이다.
명 세 서
청구범위
청구항 1
다공성 고분자 기재; 및
상기 기재의 적어도 일면에 형성되고 무기 입자와 바인더를 포함하는 코팅층을 포함하는, 분리막.
청구항 2
제1항에 있어서, 상기 무기 입자는 알루미나인, 분리막.
발명의 설명
기 술 분 야
[0001] 본 발명은 이차전지용 분리막에 관한 것이다.
배 경 기 술
[0002] 리튬 이차전지의 열적 안정성을 높이기 위해 세라믹 코팅 분리막이 사용된다.
발명의 내용
해결하려는 과제
[0003] 본 발명은 열수축을 줄인 분리막을 제공하는 것을 목적으로 한다.
과제의 해결 수단
[0004] 상기 과제를 해결하기 위하여 무기 입자의 입경을 조절한다.
발명의 효과
[0005] 열수축률이 5% 이하로 감소한다.
도면의 간단한 설명
[0006] 도 1은 분리막의 단면도이다.
발명을 실시하기 위한 구체적인 내용
[0007] 이하 실시예를 통해 설명한다.""".split("\n")
c = canvas.Canvas(out, pagesize=A4)
y = 800
for i, l in enumerate(lines):
    if y < 60:
        c.showPage(); y = 800
    c.setFont(font, 11); c.drawString(50, y, l); y -= 22
    if l.startswith('명 세 서'):
        c.showPage(); y = 800
c.save()
