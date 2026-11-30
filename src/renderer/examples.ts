export const accounts = {
  gmail: { name: '项目协作', provider: 'Gmail', mark: 'G', address: 'projects@gmail.example' },
  xjtu: { name: '西交学生邮箱', provider: '西安交通大学', mark: '交', address: 'student@stu.xjtu.example' },
  outlook: { name: '工作邮箱', provider: 'Outlook', mark: 'O', address: 'work@outlook.example' },
  qq: { name: '个人邮箱', provider: 'QQ 邮箱', mark: 'Q', address: 'personal@qq.example' },
  netease: { name: '订阅邮箱', provider: '网易 163', mark: '163', address: 'reading@163.example' },
};

export type AccountId = keyof typeof accounts;
export type FolderId = 'inbox' | 'archived' | 'sent';

type Contact = { name: string; address: string };

export interface Message {
  id: string;
  account: AccountId;
  folder: FolderId;
  sender: Contact;
  recipient?: Contact;
  subject: string;
  preview: string;
  sentAt: string;
  unread: boolean;
  body: string[];
  items?: string[];
  signoff?: string;
  attachment?: { name: string; text: string };
}

export const messages: Message[] = [
  {
    id: 'review',
    account: 'gmail',
    folder: 'inbox',
    sender: { name: '林夏', address: 'lin.xia@studio.example' },
    subject: '周一设计评审｜议程与准备材料',
    preview: '议程已经定稿，请在周一上午前补齐需要讨论的页面。',
    sentAt: '2026-11-29T10:42:00+08:00',
    unread: true,
    body: [
      '大家好，',
      '周一的设计评审定在 11 月 30 日 14:00–14:45。前半段我们走查新版工作台，后半段留给最需要同步的两个交互问题。',
      '请在周一 11:00 前把需要讨论的页面补进评审稿。提交时，顺手标出以下内容：',
    ],
    items: [
      '目前已确认的设计，以及等待团队决定的部分。',
      '空列表和搜索无结果时的界面。',
      '希望拿到的反馈，以及反馈会影响哪一步。',
    ],
    signoff: '周一见，\n林夏',
    attachment: {
      name: '设计评审准备清单.txt',
      text: '11 月 30 日设计评审\n\n14:00–14:20　走查新版工作台\n14:20–14:40　讨论两个待决交互问题\n14:40–14:45　确认分工和下一步\n\n材料请于 11:00 前补入评审稿。',
    },
  },
  {
    id: 'library',
    account: 'xjtu',
    folder: 'inbox',
    sender: { name: '图书馆服务台', address: 'library@xjtu.example' },
    subject: '本周图书馆开放时间调整',
    preview: '创新港校区图书馆周三晚间将提前闭馆。',
    sentAt: '2026-11-29T09:18:00+08:00',
    unread: true,
    body: [
      '同学你好，',
      '因阅览区照明检修，创新港校区图书馆将于 12 月 2 日（周三）20:00 闭馆，次日恢复正常开放时间。',
      '自助还书机照常开放。已预约晚间研讨室的读者可前往一楼服务台调整时段。',
    ],
    signoff: '图书馆服务台',
  },
  {
    id: 'budget',
    account: 'outlook',
    folder: 'inbox',
    sender: { name: '周文', address: 'wen.zhou@team.example' },
    subject: '11 月费用明细已核对',
    preview: '还有两笔展板制作费用需要确认归属项目。',
    sentAt: '2026-11-29T08:35:00+08:00',
    unread: false,
    body: [
      '你好，',
      '11 月本组的费用明细已经和财务对过一轮。目前有两笔展板制作费用，分别是上周三的样稿打样和周五的现场加印。',
      '如果这两笔都属于冬季活动项目，请在周一下午前回复确认，我会一起更新到月结表。',
    ],
    signoff: '周文',
  },
  {
    id: 'delivery',
    account: 'qq',
    folder: 'inbox',
    sender: { name: '北岸书店', address: 'hello@northshore-books.example' },
    subject: '预订的《建筑的边界》已到货',
    preview: '我们会在柜台为你保留到下周六。',
    sentAt: '2026-11-28T19:10:00+08:00',
    unread: true,
    body: [
      '你好，',
      '你预订的《建筑的边界》今天已经到店，柜台会为你保留到 12 月 5 日。到店后报预订姓名即可取书。',
      '书店周二至周日 11:00–20:00 营业。如果下周六前不方便过来，可以回复邮件延长保留时间。',
    ],
    signoff: '北岸书店',
  },
  {
    id: 'newsletter',
    account: 'netease',
    folder: 'inbox',
    sender: { name: '周末读信', address: 'weekly@slow-reading.example' },
    subject: '这周读完的三篇文章',
    preview: '关于夜间步行、声音档案和街角小店的三则记录。',
    sentAt: '2026-11-28T14:20:00+08:00',
    unread: false,
    body: [
      '周末好，',
      '这周与大家分享三篇关于城市的小文章。第一篇沿着夜班公交的路线散步，第二篇记下老居民听过的街巷声音，第三篇记录一家修鞋店如何搬进新街区。',
      '如果只读一篇，推荐第二篇。作者把收集到的声音按一天里的先后顺序排在一起，读起来很像在附近待了一整天。',
    ],
    signoff: '周末读信编辑室',
  },
  {
    id: 'parts',
    account: 'gmail',
    folder: 'inbox',
    sender: { name: '陈之远', address: 'zhiyuan.chen@studio.example' },
    subject: '图标交接文件已整理',
    preview: '这次统一了细线图标的描边和导航栏里的默认尺寸。',
    sentAt: '2026-11-27T16:30:00+08:00',
    unread: false,
    body: [
      '下午好，',
      '图标交接文件已整理到共享稿的「基础组件」页。我把细线图标统一成同一描边，导航栏里的默认尺寸也都调整到了 18 像素。',
      '有两枚旧图标在历史页面里还会用到，我在交接稿末尾保留了它们的使用位置。',
    ],
    signoff: '之远',
  },
  {
    id: 'study',
    account: 'xjtu',
    folder: 'inbox',
    sender: { name: '许知礼', address: 'zhili.xu@stu.xjtu.example' },
    subject: '周三课程讨论分组与教室',
    preview: '我们这组负责方法部分，集合地点改到东 2 楼。',
    sentAt: '2026-11-27T11:08:00+08:00',
    unread: true,
    body: [
      '你好，',
      '周三课程讨论安排已确认。我们这组讲方法，准备五分钟分享，再留五分钟给同学提问。教室改到东 2 楼 302。',
      '我会提前十分钟到场试投影。如果你有案例图，周二晚上发给我，现场可以用同一份课件。',
    ],
    signoff: '知礼',
  },
  {
    id: 'visit',
    account: 'outlook',
    folder: 'inbox',
    sender: { name: '何维', address: 'wei.he@team.example' },
    subject: '开放日物料运输安排',
    preview: '主楼一层的收货时段已经确认，送货走西门。',
    sentAt: '2026-11-26T15:46:00+08:00',
    unread: false,
    body: [
      '你好，',
      '开放日的物料可在 12 月 4 日 13:00–15:00 送至主楼一层。由西门进园后走临时卸货通道，服务台会引导车辆停放。',
      '我会在现场按装箱清单点收。请提醒运输方把三箱指引牌放在车尾，方便先卸。',
    ],
    signoff: '何维',
  },
  {
    id: 'notes',
    account: 'gmail',
    folder: 'archived',
    sender: { name: '林夏', address: 'lin.xia@studio.example' },
    subject: '已确认上次评审的交互调整',
    preview: '搜索状态和附件预览的改动已经确认。',
    sentAt: '2026-11-26T10:20:00+08:00',
    unread: false,
    body: [
      '大家好，',
      '上次评审确认了搜索状态和附件预览这两项调整。搜索结果沿用当前邮箱和文件夹范围，附件预览随阅读区展开。',
      '我把最终结论补进了评审稿，可以按稿中的说明继续推进。',
    ],
    signoff: '林夏',
  },
  {
    id: 'outgoing',
    account: 'outlook',
    folder: 'sent',
    sender: { name: '工作邮箱', address: accounts.outlook.address },
    recipient: { name: '何维', address: 'wei.he@team.example' },
    subject: '回复：开放日物料运输安排',
    preview: '已联系运输方，周五 13:30 左右到达西门。',
    sentAt: '2026-11-26T16:12:00+08:00',
    unread: false,
    body: [
      '何维，你好，',
      '已和运输方确认，车辆预计周五 13:30 左右到达西门。三箱指引牌会按你的安排装在车尾。',
      '到场时间如有调整，我会提前联系服务台。',
    ],
  },
];
