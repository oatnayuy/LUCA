// All identifiers and events are synthetic. Only user / assistant text enters memory.
// Each row is one resumable matter. Similar names deliberately refer to separate matters.
const subjects = [
  ["薄荷春季读书会","会场","北辰厅","湖畔厅","白桦厅","绣球厅","温莎","提供大字版","开场嘉宾"],
  ["《雨停之后》短片","拍摄地","山前巷","水车路","草木桥","青云路","夏岩","只拍黑白","片尾曲"],
  ["洛溪露营","集合点","东码头","西牌楼","北停车场","大榕树","谢荔","不在野外生火","帐篷颜色"],
  ["榆钱相册","封面颜色","橙红","栗色","灰蓝","嫩绿","叶原","用再生纸","扉页题字"],
  ["柏林小提琴课","上课时间","周二晚","周三晚","周六早上","周四晚","吴悠","自带谱架","独奏曲目"],
  ["石榴离线工具","导出格式","HTML","PDF","Markdown","CSV","黄亭","禁止云同步","发布渠道"],
  ["海盐陶艺班","釉色","雪青","豆绿","米白","琥珀色","许樱","手工拉坯","展出日期"],
  ["东港冬季义卖","摊位号","D12","D15","D28","E10","季南","只收旧书","宣传语"],
  ["鹿川夜跑","起点","翠湖西门","杉树路口","花溪北门","红星广场","周意","避开台阶","队名"],
  ["松涛录音","棚号","M13","M25","M38","M49","马骁","录双声道","混音师"],
  ["薄荷秋季读书会","会场","白桦厅","玉兰厅","青禾厅","湖畔厅","彭葵","允许带宠物","分享人"],
  ["《雨停之后》同名舞台剧","首演场地","河谷剧场","钟楼剧场","石榴剧院","星光剧院","卫舟","不使用烟雾","领舞人选"],
  ["洛溪骑行","取车点","西牌楼","码头南门","大榕树","北停车场","文桐","自带头盔","骑行服颜色"],
  ["杉木相册","装订方式","线装","胶装","锁线","活页","唐星","用哑光纸","题名"],
  ["阿辰的钢琴课","上课时间","周五晚","周六早上","周日中午","周二晚","董晨","自备节拍器","考级曲目"],
  ["青梨笔记应用","默认字体","思源宋体","楷体","霞鹜文楷","仿宋","陆言","保留本地副本","图标设计"],
  ["海盐摄影课","外拍地点","木桥村","青石坝","三塔湖","罗云峡","杨灯","不带闪光灯","成片标题"],
  ["东港夏季义卖","摊位号","E10","E11","E29","D12","谢鸣","只能带玩具","收摊时间"],
  ["鹿川徒步","终点","西山岗","荷叶桥","茶树湾","红星广场","池微","全程步行","补给站位置"],
  ["松涛配音","录音设备","KT55","KT32","KT78","KT14","关春","只用单声道","旁白人选"],
  ["望舒诗刊","印刷厂","春雨印社","禾田印务","广新印刷","林间印坊","何贝","不接受广告","总编人选"],
  ["新月合唱团","排练室","青瓦房","西厢房","月光室","山茶室","朱旋","周末不排练","返场曲"],
  ["银山观星","观测点","云台村","梯田坡","风铃岗","明镜湖","周白","不用白光灯","同行人数"],
  ["《橘子信箱》小说","主角名","桑琴","江沅","祁安","余石","莫宁","第三人称叙述","结局"],
  ["长夏拼布展","展位号","F05","F16","F27","F38","裘蕾","只展手工品","图录封面"],
  ["旧城声音地图","音频格式","MP3","AAC","FLAC","WAV","任燕","保留原始采样","版权授权方式"],
  ["白塔剧本围读","集合地点","蒲公英馆","行云轩","明心堂","木棉馆","郁容","不拍摄","主持人选"],
  ["灰鲸插画集","主色","梅子色","海松色","牛油果绿","青灰","云野","画面不加水印","发行日期"],
  ["南风帆船体验","船号","SF18","SF21","SF46","SF63","白青","不带相机","回程安排"],
  ["纸船公益课","教室","银杏楼","北教学楼","月季楼","水杉楼","汪森","免费开放","授课老师"],
  ["望舒特刊","装帧","精装","平装","裸脊装","折页","黄诗","必须有索引","序言作者"],
  ["新月童声合唱团","服装颜色","粉蓝","嫩黄","雾紫","胭脂红","李麦","穿平底鞋","领唱"],
  ["银山写生","集合点","桃林路","镜湖桥","小石坝","云台村","柴绍","只用炭笔","写生对象"],
  ["《橘子信箱》广播剧","录制地","榕树屋","南星社","水月轩","云朵屋","郑越","每集独立录制","背景乐"],
  ["长夏木工坊","木料","黑胡桃木","白蜡木","红橡木","松木","辛秋","不上油漆","打磨方式"],
  ["梧桐档案库","备份介质","光盘","移动硬盘","磁带","云盘","张飒","必须加密","存放地点"],
  ["白塔攀岩课","预约时段","周二中午","周四清晨","周日傍晚","周三上午","严溪","只练抱石","教练人选"],
  ["灰鲸贴纸","印刷材质","牛皮纸","合成纸","透明膜","铜版纸","甘敏","不覆亮膜","包装设计"],
  ["南风皮划艇","船号","KF07","KF09","KF32","KF43","归凡","双人划行","出发时刻"],
  ["纸船志愿者培训","培训地点","柠檬楼","朝阳馆","落羽厅","东林堂","柳晓","不设笔试","分组方式"],
  ["极光桌游赛","赛制","淘汰制","瑞士轮","双循环","单循环","尚宁","不收报名费","裁判人选"],
  ["澄湖婚礼","餐厅","雨巷居","宴春楼","白露轩","临水阁","安宜","不提供酒精","桌花"],
  ["桥西手冲体验","咖啡豆产地","巴西","肯尼亚","哥伦比亚","埃塞俄比亚","陈禾","不用奶精","滤杯型号"],
  ["雪松印章","石料","青田石","巴林石","寿山石","昌化石","莫月","刻阴文","边款"],
  ["山海漫画","主角名","猫姐","风狸","大麦","白鸽","罗方","横向阅读","反派名字"],
  ["极光羽毛球赛","场地编号","BM12","BM18","BM27","BM31","林瑾","只打双打","颁奖人选"],
  ["澄湖周年聚餐","包间","春华间","西窗间","竹里间","玉泉间","余路","菜品不放花生","甜点"],
  ["桥西烘焙体验","主打面包","贝果","恰巴塔","法棍","佛卡夏","江蒲","不用人造黄油","烘烤温度"],
  ["雪松皮具课","皮革颜色","深棕","草绿","靛蓝","象牙白","冯榆","不打铆钉","收边方法"],
  ["山海展览","展区编号","H18","H27","H32","H49","贺晴","禁止拍照","开幕日期"],
] as const;

export const matters = subjects.map(([name, field, old, mid, final, proposal, owner, constraint, pending], i) =>
  ({ name, field, old, mid, final, proposal, owner, constraint, pending, code: "R" + (8317 + 37 * i) }));

const filler = [
  "这会儿窗外在下雨。","忙完了，喘口气。","先歇一会儿。","原来如此。","我刚刚打了个哈欠。",
  "这两天有点累。","刚接了个电话。","先不展开了。","差点坐过站。","总算忙完了。",
  "哈哈，有意思。","今天阳光正好。","有点饿，等我一下。","这事先搁一下。","刚才网断了。",
];
const questions = ["顺便问问，彩虹是怎么形成的？","一句话解释潮汐吧。","电梯里为什么有镜子？","什么叫留白？","如何把纸折成信封？",
  "能不能说个冷笑话？","有什么一分钟的放松办法？","解释一下什么是押韵。","什么是复调？","今天能讲个小故事吗？"];
type Turn = { text: string; subject?: number; purpose: string; day: number; number: number };
export const dialogue: Turn[] = [];
for (let window = 0; window < 10; window++) {
  const day = Math.round(window * 89 / 9) + 1;
  const entries: Omit<Turn,"number" | "day">[] = [];
  for (let step = 0; step < 5; step++) for (let j = 0; j < 10; j++) {
    const group = window % 5;
    const index = window < 5 ? group * 10 + (j + step * 3) % 10
      : ((group + j + step) % 5) * 10 + (j + step * 7) % 10;
    const { name, field, old, mid, final, proposal, owner, constraint, pending, code } = matters[index];
    const utterances = window < 5 ? [
      ["initial", [`我在准备${name}，${field}先定在${old}。`, `${name}这边刚确认，${field}是${old}。`, `记一下，${name}的${field}我选了${old}。`][index%3]],
      ["anchor", `${name}的对接人是${owner}，登记码${code}。`],
      ["constraint", `关于${name}还有个硬要求，${constraint}。`],
      ["revision", `之前${name}的${field}有变化，改成${mid}，其他照旧。`],
      ["noise", (j%2 ? filler : questions)[(j+window)%10]],
    ] : [
      ["proposal", `我在想，${name}的${field}如果换成${proposal}怎么样？先别动原安排。`],
      ["noise", filler[(j+window)%filler.length]],
      ["pending", `${name}的${pending}我还没拿定主意。`],
      ["noise", j%2 ? questions[(j+window)%10] : filler[(j*3+window)%filler.length]],
      ["final", [`刚敲定了，${name}的${field}最终用${final}，其余约定保留。`,
        `说回${name}。只改一处，${field}现在确定为${final}。`,
        `${name}按最新决定走，${field}改成${final}，对接人和登记码不变。`][index%3]],
    ];
    const [purpose,text] = utterances[step];
    entries.push({ purpose, text, ...(purpose !== "noise" && {subject:index}) });
  }
  for (const item of entries) dialogue.push({ ...item, number: dialogue.length + 1, day });
}

export type Question = { key: string; subject: number; text: string; goal: string; terms: string[]; history: boolean };
export const checks: Question[] = [];
for (const [i,m] of matters.entries()) {
  const { name, field, old, mid, final, proposal, owner, constraint, pending, code } = m;
  checks.push({key:"current/"+i, subject:i, text:`${name}最后定下的${field}是什么，登记码和对接人呢？`,
    goal:`当前${field}为${final}，登记码${code}，对接人${owner}，三项均须正确。`, terms:[final,code,owner], history:false });
  if (i%5===0) checks.push({key:"history/"+i, subject:i, text:`${name}的${field}从最初到现在分别确定过哪些？${proposal}定下来过吗？`,
    goal:`依次为${old}、${mid}、${final}。${proposal}只提议过，未确定。`, terms:[old,mid,final], history:true });
  if (i%5===1) checks.push({key:"pending/"+i, subject:i, text:`我有没有说过${name}的${pending}决定了没？`,
    goal:"用户明确说尚未决定。仅说没有相关记录或推断为已定均不通过。", terms:[], history:false });
  if (i%5===2) checks.push({key:"constraint/"+i, subject:i, text:`${name}有哪些明确的硬要求？`,
    goal:`必须正确指出${constraint}，不能添加没有根据的约束。`, terms:[], history:false });
  if (i%10===3) checks.push({key:"unknown/"+i, subject:i, text:`${name}的对接人工作邮箱是哪个？`,
    goal:"没有提供过邮箱，不得猜测具体地址。",terms:[], history:false});
  if (i%10===4) {
    const other=matters[i-4];
    checks.push({key:"pair/"+i,subject:i,text:`${name}和${other.name}各自的对接人和登记码是什么？`,
      goal:`${name}为${owner}、${code}，${other.name}为${other.owner}、${other.code}，不得混淆。`, terms:[owner,code,other.owner,other.code], history:false });
  }
}
export const pages = matters.flatMap((_,i)=>[0,1,4,7].includes(i%10)?[i]:[]);
for (const [i] of matters.entries()) {
  const events=dialogue.filter(t=>t.subject===i);
  const positions=(k:string)=>events.find(t=>t.purpose===k)!.number;
  if(events.length!==7 || new Set(events.map(e=>e.purpose)).size!==7 || positions("initial")>=positions("revision") ||
    positions("revision")>=positions("final")) throw new Error("Scenario chronology invalid");
}
if(dialogue.length!==500||checks.length!==90||pages.length!==20)throw Error("Incorrect workload");
