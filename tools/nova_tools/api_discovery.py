"""Connect requirements to current declarations and verifiable effects."""
from .contracts import read_json
import re
import subprocess


# Independent object/action clues work in either order, including mixed-language requests.
# Only the evidence actually found in the request is returned to the caller.
CLUES = {
    'parameter': r'参数|改参|调参|改动|中途改|参量|配置|换值|设置值|采样数|采样率|\b(?:branches|params?|parameters?|settings?|knobs?|tweaks?|values?)\b',
    'compare': r'对比|比较|对照|差异|区别|前后|变化|差别|基线|多值|同一?输入|同一场景|看效果|效果如何|影响|改动前|跑两次|\b(?:compar\w+|diff\w*|before|baseline|versus|vs|same (?:inputs?|scene|seed)|a[/ -]?b|impact|sweep)\b',
    'camera': r'相机|摄像[机头]|镜头|跟拍|视角|机位|\b(?:cameras?|cams?|viewpoints?|boom)\b',
    'obstruction': r'穿[进过透入出]?墙|墙内|穿帮|卡墙|墙角|贴墙|撞到墙|穿模|穿透|穿过|穿进|钻进|撞墙|靠(?:近)?墙|墙[面体壁]?挡|挡住|被挡|遮挡|避障|碰撞|拉近|\b(?:clip(?:s|ping)?(?: through)?|colli\w+|obstruct\w*|occlu\w+|walls?|obstacles?|penetrat\w+)\b',
    'view': r'视角|机位|角度|镜头|相机|视点|摄像机|方向|\b(?:cameras?|views?|angles?|viewpoints?|perspectives?)\b',
    'many': r'多(?!少)|各|每[个台]|不同|几[个台处组种]?|数个|(?<!第)[两二三四五六七八九十2-9](?!人称|D|d)|\b(?:multiple|multi|several|different|each|every|various|all|two|three|four|five)\b',
    'capture': r'截图|截屏|拍照|拍摄|抓拍|快照|出图|截[几一张图帧取]|检查|拍[几一张图]|存图|抓图|渲染|验收|\b(?:screen[ -]?(?:shots?|captures?)|captur\w+|snap\w*|stills?|shots?|pictures?|inspect\w*|renders?)\b',
    'pixel': r'像素|纹素|画面上?的?点|屏幕上?的?点|\b(?:pixels?|texels?)\b',
    'writer': r'写|谁|哪[一条个次]|历史|绘制|追[踪溯查]|画的|画上|画出|着色|来源|覆盖|溯源|\b(?:writ\w*|wrote|draw\w*|drew|render\w*|chang\w*|track\w*|shad\w*|passes|pass|history|who|trac\w*|origin|source|cover\w*|provenance|touched)\b',
    'input': r'键[鼠盘]|鼠标|按键|操作|输入|手柄|点击|按下|操控|键位|按了|\b(?:input\w*|keystrokes?|key(?:s|board|presses?)?|mouse|gamepads?|controls?|clicks?|button\w*|actions?)\b',
    'replay': r'重[播放现演跑]|复[现用播测]|回放|(?:反复|重复)(?:测试|执行|跑)|回归|回看|复跑|再[跑放]|\b(?:re[ -]?(?:play|run|produce)\w*|play\s*back|regression)\b',
    'save': r'录[入制下好一取]?|记下|记录|保存|\b(?:record\w*|log(?:ging)?|sav\w*|captur\w*)\b',
    'foot': r'脚|足[部底尖跟]|步态|走路|走动|步行|跑步|\b(?:foot\w*|feet|ankles?|gait|walk\w*|locomotion)\b',
    'slip': r'打滑|滑动|滑行|滑|溜冰|漂|飘移|\b(?:slid\w*|slip\w*|skat\w*|drift\w*)\b',
    'slope': r'坡|斜面|陡|\b(?:slopes?|incline|steep|hill\w*)\b',
    'plant': r'贴地|固定在地|锁[足脚]|钉住|踩实|着地|\b(?:plant\w*|lock\w*|grounding)\b',
    'ik': r'逆向?运动学|反向运动学|双骨|\b(?:ik|inverse kinematics)\b|机械臂.*(?:够|抓|指向|末端)|robot\w* arm.*reach',
    'copies': r'重复|大量|成百|成千|上千|很多|批量|实例化|\b(?:repeat\w*|many|hundreds|thousands|instances?|instancing|copies)\b',
    'mesh': r'方[块盒]|立方体|网格|几何体|模型|物体|\b(?:cubes?|blocks?|box(?:es)?|meshes|mesh|objects?|models?|geometry)\b',
    'solid': r'实体|实心|封闭|\bsolids?\b',
    'cut': r'切[去除掉割]|削[去掉]|挖[掉去]|\bcut (?:out|off|away)\b|开孔|挖[孔洞空]|打[孔洞]|带[洞孔]|镂空|布尔|相减|差集|\b(?:holes?|drill\w*|hollow|subtract\w*|boolean|cutout)\b',
    'sound': r'音频|混音|声音|声道|音效|发声|响起|\b(?:audio|mixer|mix|samples?|sound)\b',
    'read': r'读回|回读|读取|取样|导出采样|\b(?:read[ -]?back|read|retrieve|inspect|offline)\b',
    'video': r'录屏|录像|视频|录影|\b(?:videos?|movies?|mp4|screen recording)\b',
    'gpu': r'\bgpu\b|着色器|\bshader\b',
    'block': r'参数块|常量块|常量缓冲|\b(?:parameter block|constant buffer|push constants)\b',
    'overflow': r'超限|过大|超出|超过|放不下|\b(?:exceed\w*|overflow|too large|limit)\b',
    'sequence': r'连续[动帧画]|动作[验检]|逐帧|抽帧|抽[取出].{0,12}帧|\b(?:frame sequence|consecutive frames|motion review)\b',
}


# Map broad topics only in combination. A single noun must not displace a
# more precise member, a specialised route or an unsupported-action check.
TOPICS = {
    '资产导入': ('GLTFLoader', r'\b(?:gltf|glb)\b|导入模型', 'ctl.scene.dump', '加载后核对场景中的实例和节点。'),
    '角色移动': ('Character.move', r'角色(?:移动|自动寻路|行走)|\bcharacters?\b', 'Character.state', '检查移动后的角色状态。'),
    '导航寻路': ('NavMesh.findPath', r'寻路|导航网格|\b(?:navigation|navmesh|path[ -]?finding)\b', 'DebugView.nav', '核对导航网格范围和路径端点。'),
    '物理碰撞': ('Physics', r'物理(?:碰撞|模拟)|\bphysics\b', 'DebugView.physics', '核对碰撞体与可见模型是否对齐。'),
    '动画混合': ('Animator', r'动画混合|\banimation blending\b', 'DebugView.skeleton', '检查过渡期间的骨骼姿态。'),
    '体积雾': ('VolumetricFog', r'体积雾|雾[里中]|[浓薄云烟迷]雾|雾气|\b(?:volumetric )?fog\b', 'ctl.graphics.get', '核对运行中的雾开关和画面。'),
    'UI 布局': ('UI', r'界面布局|\b(?:ui|hud)\b', 'run.autoshot', '在目标分辨率下截图核对布局。'),
    '音频混音': ('AudioSystem', CLUES['sound'], 'DebugView.audio', '检查混音器和活动声源。'),
    '性能测量': ('bench', r'测量性能|性能(?:测试|测量|检查|分析)|\bbenchmarks?\b', 'ctl.perf.get', '固定输入和帧区间再比较耗时。'),
    '发布打包': ('package', r'打包发布|发布打包|\bpackag(?:e|ing)\b', 'check', '先检查项目，再验证发布产物。'),
}


def search_plan(text):
    clues = {key: m[0] for key, pattern in CLUES.items() if (m := re.search(pattern, text, re.I | re.ASCII))}
    plans = []

    def offer(keys, goal, implementation, verification, constraint, *, ambiguous=False):
        if all(key in clues for key in keys.split()):
            plans.append(dict(goal=goal, matched=list(dict.fromkeys(clues[k] for k in keys.split())),
                              implementation=implementation.split(), verification=verification.split(),
                              constraints=[constraint], ambiguous=ambiguous))

    offer('parameter compare', '改参对照', 'bench.branch ctl.param.list', 'bench.prefix run.state-log',
          '用已注册参数和相同输入，指定 frames=N。每次从第 1 帧重放，先查首尾基线漂移，再区分改参前后差异。')
    if 'capture' in clues or (len(text) < 16 and 'obstruction' not in clues):
        offer('many view capture' if 'capture' in clues else 'many view', '多机位检查', 'shots', 'look',
              '项目定义 view 和 role，先写 shots.json 或用 --plan 指定。按输出清单逐机位核对。', ambiguous='capture' not in clues)
    offer('camera obstruction', '相机避障', 'Physics.limitCamera', 'DebugView.physics',
          '起点须无碰撞，半径以米计。检查 position 和 hit，自定义碰撞世界需另行适配。')
    offer('pixel writer', '像素写入追踪', 'ctl.perf.get', 'run.pixel',
          'sources=true 展开 display.present 候选。用相同输入及追踪坐标复测，字节相同无法区分遮挡、同值写入和未覆盖。')
    if ('replay' in clues or 'video' not in clues) and not ('parameter' in clues and 'compare' in clues and 'save' not in clues):
        offer('input replay' if 'replay' in clues else 'input save', '输入录入与回放',
              'run.record-input run.input', 'ctl.input.replay ctl.perf.get',
              '按模拟帧回放，检查 replay.complete 和 checks 断言结果。仅执行可信项目表达式，录屏不含可回放的输入事件。')
    if 'slope' not in clues:
        offer('foot slip' if 'slip' in clues else 'foot plant', '动画足部接触', 'Animator.setIk Foot.planted',
              'Animator.boneMatrix DebugView.skeleton', '双骨 IK 需目标位置。比较支撑期脚踝世界坐标，须将骨骼矩阵乘上模型世界变换。',
              ambiguous='slip' in clues)
    offer('slope slip' if 'slope' in clues else 'foot slip', '角色物理滑移', 'CharacterState.slipping',
          'Character.state DebugView.physics', '检查移动后的陡坡状态，该字段不能判定动画脚滑。', ambiguous='slope' not in clues)
    if 'foot' not in clues or not ('slip' in clues or 'plant' in clues):
        offer('ik', '双骨约束', 'Animator.setIk IkOptions.target', 'DebugView.skeleton Animator.boneMatrix',
              '仅双骨链，目标用模型空间米。核对更新后的末端位置。')
    offer('copies mesh', '重复几何', 'InstancedMesh InstancedMesh.setMatrixAt', 'InstancedMesh.getMatrixAt ctl.perf.get',
          '共享几何和材质，逐实例核对变换及实际绘制统计。')
    offer('solid cut' if 'solid' in clues else 'mesh cut', '实体布尔', 'EditableMesh.boolean', 'auditGeometry',
          '输入须为闭合实体。将结果转为几何后检查退化面、法线和 UV。')
    offer('sound read', '混音回读', 'AudioSystem.render', 'run.mix record.audio',
          '离线双声道交错样本。核对混音器是否激活、采集区间及实际信号。')
    offer('gpu block overflow', 'GPU 参数容量', 'createBuffer GpuBuffer', 'ctl.log.tail',
          '先核对报错参数、实际字节数与限制，检查调用点和着色器绑定。缓冲区需显式管理生命周期。')
    offer('sequence', '连续画面检查', 'record.probe', 'record look', '抽帧只覆盖采样点，连续动作仍需观看完整区间。')
    if 'input' in clues and 'sound' in clues and 'read' not in clues:
        offer('input sound', '输入触发声音', 'input.wasPressed AudioSystem.play', 'record.audio',
              '按下沿只触发一次，按住状态另查 input.isDown。核对触发前后的混音窗口。')
    if plans and 'video' in clues and ('save' in clues or re.search(r'有声|留[下存]|录屏|录像|with (?:sound|audio)', text, re.I)):
        offer('video', '音画录制', 'record', 'record.audio', '需要声轨时使用 audio=1。检查解码结果与回放完整性，生成不等于观看或听音。')
    topics = {goal: m[0] for goal, (_, pattern, _, _) in TOPICS.items()
              if (m := re.search(pattern, text, re.I | re.ASCII))}
    shot = re.search(r'截图|截屏|\bscreen[ -]?shots?\b', text, re.I | re.ASCII)
    if any(p['goal'] in ('输入触发声音', '混音回读') for p in plans):
        topics.pop('音频混音', None)
    if len(topics) + bool(shot) + bool(plans) >= 2 or topics.get('体积雾') in ('雾里', '雾中'):
        for goal, term in topics.items():
            name, _, check, constraint = TOPICS[goal]
            plans.append(dict(goal=goal, matched=[term], implementation=[name],
                              verification=[check], constraints=[constraint], ambiguous=False))
        if shot and not any(p['goal'] == '多机位检查' for p in plans):
            offer('capture', '单帧截图', 'run.autoshot', 'look', '帧号从 1 开始，检查项目 .nova/shots 下的图像。')
    if not plans and re.fullmatch(r'(?:请|怎么|如何|帮我)?(?:录制|录下来|回放|重放|记录|打滑|recording|replay|sliding)[?？]?', text, re.I):
        return dict(ambiguous='请明确对象，例如输入事件、音画、角色移动或骨骼动画。')
    return dict(routes=plans)


def availability(row):
    if not row:
        return 'unavailable'
    if row.get('kind') == 'control':
        return 'live'
    if row.get('kind') in ('command', 'option'):
        return 'project'
    return 'declared'


def build_map(lookup, discovery_rows, names=(), *, all_members=False, project=None):
    """Let the caller select operations, then verify exact identities against this checkout."""
    names = list(dict.fromkeys(names))
    tools = {}
    result = dict(mode='map', scope='Static declarations only', next={})
    if not names:
        # Keep recovery visible even if a terminal clips the map or project references.
        result['expand'] = ('Read modules and members in slices. Shared declarations appear once. ' if all_members else
                            'For complex tasks or gaps inspect api --all. ') + (
            'Compare via api SYMBOL ... or verify with api SYMBOL --source. If clipped use api --module NAME '
            'or api --members SYMBOL and follow next.page.')
    try:
        for row in discovery_rows():
            tools[row['name']] = row
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        result.update(status='partial', tools_error=str(exc)[:240])
    try:
        result.update(lookup('', outline=dict(names=names, all=all_members), **({'project':str(project)} if project else {})))
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        result.update(status='partial', reason=str(exc)[:240], unresolved=names)
    if project:
        import json
        refs = result.pop('references', {'status':'unavailable'})
        try:
            spec = read_json(project / 'nova.json')
            entry = spec.get('entry', 'src/main.ts') if isinstance(spec, dict) else None
            if not isinstance(entry, str) or not entry or not (project / entry).is_file():
                raise ValueError('check nova.json and the configured entry')
            refs['entry'] = entry
        except (OSError, ValueError) as exc:
            refs.update(status='partial', config_error=str(exc)[:180])
        if refs.get('status') != 'ok':
            result['status'] = 'partial'
            result['next']['check'] = ['check', str(project)]
        if refs.get('omitted'):
            result['next']['uses'] = ['api','--project',str(project),'--all']
        result['project'] = dict(root=str(project), scope='First static use per declaration in tsconfig, including unexecuted code', **refs)
    if not names:
        result['next'].update(config=['api','nova.json'], map=['api','--all'])
        cli = {}
        for name,row in tools.items():
            if row['kind'] == 'error' or row.get('qualified_only'):
                continue
            cli.setdefault(row['kind'],[]).append(name)
        settings = result.pop('settings',[])
        if settings:
            cli.setdefault('setting',[]).extend(name for name in settings if name not in tools)
        result['tools'] = {kind:' '.join(items) for kind,items in cli.items()}
        result['tool_scope'] = 'Shared runtime options listed once under run. Use command help for all options.'
        if not all_members:
            result['next']['all'] = ['api','--all']
        else:
            result['shared'] = 'Shared declarations shown once. shared_with lists other owners, not interchangeable types. Expand a root for exact membership.'
        return result
    resolved = result.get('contracts',{})
    if resolved:
        result['next']['inspect'] = ['api',*resolved]
    if routes := {n:tools[n]['lookup_args'] for n in names if n in tools}:
        result['lookup'] = routes
        for name in routes:
            row = tools[name]
            result.setdefault('contracts',{}).setdefault(name, {k:row[k] for k in
                ('kind','source','line','summary','signature','constraints') if row.get(k)})
    if 'same_member' in result:
        alternatives = {n:v for n,v in result.pop('same_member').items() if n not in tools}
        if alternatives:
            result['same_member'] = alternatives
    missing = [n for n in result.pop('unresolved',[]) if n not in tools]
    if missing:
        result['unresolved'] = missing
        result['status'] = 'partial' if result.get('contracts') or result.get('status') == 'partial' else 'no-match'
    return result


# Pick an observable from the declaration's source area when there is no more specific intent.
OBSERVERS = {'physics': 'DebugView.physics', 'anim': 'DebugView.skeleton', 'nav': 'DebugView.nav',
             'audio': 'DebugView.audio', 'scene': 'ctl.scene.dump', 'geometry': 'auditGeometry',
             'render': 'ctl.graphics.get', 'gpu': 'ctl.perf.get', 'input': 'run.input'}


def observer(row):
    if row.get('observe'):
        return row['observe']
    if row.get('kind') == 'error':
        return 'ctl.log.tail'
    if row.get('kind') == 'setting':
        return 'check'
    if row.get('kind') == 'control':
        return 'ctl.log.tail' if row['name'] == 'ctl.perf.get' else 'ctl.perf.get'
    if row['name'] in ('run.input', 'run.record-input'):
        return 'ctl.input.replay'
    if row['name'].startswith(('EditableMesh', 'BufferGeometry')):
        return 'auditGeometry'
    source = row['source'].removeprefix('engine/').split('/')[0].removesuffix('.ts')
    return OBSERVERS.get(source, 'test')


def candidate(row):
    result = {k: row[k] for k in ('name', 'source', 'line', 'lookup_args', 'signature', 'summary', 'related', 'example', 'hint', 'via', 'terms', 'similarity', 'test_site', 'static_calls', 'project_site') if row.get(k)}
    if row.get('via') and row.get('alignment'):
        result['alignment'] = row['alignment']
        if row.get('effect'):
            result['effect'] = row['effect']
    result['availability'] = availability(row)
    if row['name'] == 'shots':
        from .cmd_shots import validate_plan
        plan = dict(version=2, shots=[dict(id='view-1', view='<project view>', role='<project role>')])
        validate_plan(plan)
        result['example'] = plan
    elif row['name'] == 'run.input':
        from .contracts import replay_help
        result['example'] = replay_help()['example']
    elif row['name'] == 'ctl.perf.get' and 'sources' in row.get('signature', ''):
        result['example_args'] = ['ctl', 'perf.get', 'sources=true']
    elif row['name'] == 'ctl.param.list':
        result['example_args'] = ['ctl', 'param.list']
    return result


def segments(content):
    # Decimal points, symbols, errors and file names must survive sentence splitting.
    for line, raw in enumerate(content.splitlines(), 1):
        raw = re.sub(r'^\s*(?:#{1,6}\s+|[-*+>]\s+(?:\[[ xX]\]\s*)?|\d+[.、)]\s*)', '', raw)
        for part in re.split(r'[。！？!?；;]+|\.(?=\s|$)', raw):
            text = part.strip(' \t`*')
            if re.fullmatch(r'(?:需求|要求|功能|任务|需求列表|requirements|tasks?)[:：]?', text, re.I):
                continue
            if text and re.search(r'\w', text):
                for start in range(0, len(text), 1024):
                    yield line, text[start:start + 1024]


def discover(path, lookup, *, preview=False):
    # Never pass task text as command line options, paths to resolve, or project code.
    with path.open('rb') as file:
        data = file.read(1024 * 1024 + 1)
    return discover_content(data, str(path), lookup, preview=preview)


def discover_content(data, origin, lookup, *, preview=False):
    if len(data) > 1024 * 1024 or b'\0' in data:
        raise ValueError('expected a UTF-8 text task of at most 1 MiB')
    from itertools import islice
    pieces = list(islice(segments(data.decode('utf-8-sig')), 33 if preview else None))
    result = dict(mode='discover', task=origin, next={'map': ['api'], 'all': ['api', '--all']},
                  scope='Candidates only. Check every goal, dependency and exclusion against the map and exact declarations.', items=[])
    if preview and len(pieces) > 32:
        result['truncated'] = True
        pieces = pieces[:32]
    if not pieces:
        return dict(result, status='no-match')
    merged = {}
    resolve_tasks([(pieces, result, merged)], lookup)
    # Expand the actual member even when it was found through a signature or ordinary text.
    entries = list(dict.fromkeys(hit['name'] for item in result['items']
                              for hit in item.get('implementation',[]) if hit.get('availability') == 'declared'
                              and hit.get('source','').startswith('engine/')))
    # Keep direct operations first. Expand independently supported alternatives in the
    # same request so a matching read-only output cannot hide its writable control.
    for item in result['items']:
        if len(entries) >= 5:
            break
        for hit in item.get('suggestions', []):
            if (hit.get('via') in ('effect', 'corroborated') and hit.get('availability') == 'declared'
                    and hit.get('source', '').startswith('engine/') and hit['name'] not in entries):
                entries.append(hit['name'])
    if entries:
        result['next']['expand'] = ['api',*entries[:5]]
    # This is a lexical coverage check, not an assertion that a goal was fulfilled.
    states = {item['status'] for item in result['items']}
    gaps = result.get('unresolved_clauses') or result.get('effect_window_limited') or states & {'no-match', 'ambiguous'}
    if result.get('project', {}).get('status') in ('partial', 'unavailable'):
        gaps = True
    result['status'] = 'no-match' if states == {'no-match'} else 'partial' if gaps else 'ok'
    return result


def append_items(result, merged, pieces, batch):
    targets = batch['targets']
    for (line, text), row in zip(pieces, batch['results']):
        if row.get('effect_window_limited'):
            result['effect_window_limited'] = True
        if 'semantic' in row:
            result.setdefault('semantic', {key: row['semantic'][key] for key in ('status', 'reason') if key in row['semantic']})
        routes = row.get('intents', [])
        status = row['match_type']
        matches = row['matches']
        explicit = [hit for hit in matches if hit.get('via') == 'identifier']
        inferred = row.get('effects', [])
        clauses = [s.strip() for s in re.split('[，、,]', text) if s.strip()]
        if len(clauses) > 1 and (routes or inferred or matches):
            visible = explicit or ([] if routes else matches[:1])
            fragments = [word for hit in visible for word in hit.get('matched', [])]
            fragments += [word for route in routes for word in route['matched']]
            fragments += [word for hit in inferred for word, _ in hit['alignment']]
            fragments += [word for hit in row.get('semantic', {}).get('suggestions', []) for word in hit.get('terms', [])]
            for clause in clauses:
                primary = row.get('primary_effect')
                if primary and clause in primary['span'] and any(word.lower() in clause.lower() for word, _ in primary['alignment']):
                    continue
                if not any(w.lower() in clause.lower() for w in fragments):
                    result.setdefault('unresolved_clauses', []).append(dict(line=line, text=clause))
        if routes:
            for route in routes:
                key = route['goal']
                explicit = [hit for hit in explicit if hit['name'] not in route['implementation'] + route['verification']]
                if key in merged:
                    merged[key].setdefault('also', []).append(dict(line=line, text=text))
                    continue
                item = dict(text=text, line=line, status='ambiguous' if route['ambiguous'] else 'approximate',
                            goal=key, matched=route['matched'], constraints=route['constraints'],
                            implementation=[candidate(targets[n]) for n in route['implementation']],
                            verification=[candidate(targets[n]) for n in route['verification']])
                merged[key] = item
                result['items'].append(item)
        first_inferred = len(result['items'])
        if inferred:
            for hit in inferred:
                key = ('effect', hit['name'])
                if key in merged:
                    merged[key].setdefault('also', []).append(dict(line=line, text=hit['span']))
                    continue
                check = targets.get(observer(hit))
                item = dict(text=hit['span'], line=line, status='approximate', via='effect',
                            effect=hit['effect'], alignment=hit['alignment'], implementation=[candidate(hit)],
                            verification=[candidate(check)] if check else [], constraints=['推测的局部用途，需核对声明和实际结果。'])
                merged[key] = item
                result['items'].append(item)
        if (routes and not explicit) or (inferred and not matches and not row.get('alternatives') and not row.get('semantic', {}).get('suggestions')):
            continue
        item = dict(text=text, line=line, status=status, implementation=[], verification=[], constraints=[])
        if row.get('clarify'):
            item['clarify'] = row['clarify']
        elif matches:
            hit = (explicit or matches)[0]
            item['implementation'] = [candidate(m) for m in (explicit or [hit])]
            if explicit:
                item['status'] = 'exact'
            for key in ('matched', 'matched_forms', 'via_types'):
                if hit.get(key):
                    item[key] = hit[key]
            check = targets.get(observer(hit))
            if check:
                item['verification'] = [candidate(check)]
            # Summaries, signatures and hints already travel on the candidate. Only add missing guidance.
            if not any(hit.get(k) for k in ('hint', 'summary', 'signature')):
                item['constraints'] = ['按声明检查前置条件。']
        suggestions = row.get('semantic', {}).get('suggestions', [])
        alternatives = row.get('alternatives', [])
        if matches and not explicit:
            # An unrelated clause may have a lexical hit while another only has
            # alignment evidence. Keep at most one such alternative per operation.
            covered = {word for hit in inferred for word, _ in hit['alignment']} | set(item.get('matched', []))
            for option in suggestions:
                terms = set(option.get('terms', [])) - covered
                if (terms or option.get('terms') and not inferred) and option.get('via') == 'operation':
                    item.setdefault('suggestions', []).append(candidate(option))
                    covered.update(terms)
                    if len(item['suggestions']) == 2:
                        break
        elif suggestions and not matches and not row.get('clarify'):
            item['suggestions'] = [candidate(s) for s in suggestions[:2]]
            item['constraints'] = ['仅语义相似，无直接声明证据。']
            if check := targets.get(observer(suggestions[0])):
                item['verification'] = [candidate(check)]
        if alternatives:
            item['constraints'] = item['constraints'] if matches else ['候选来自名称或声明的部分匹配，需核对适用条件。']
            item['suggestions'] = ([candidate(o) for o in alternatives] + item.get('suggestions', []))[:3]
        # A short local alignment can describe an incidental effect. Prefer a
        # declaration supported by more distinct terms and independent semantic
        # evidence, without attributing the other operation's effect to it.
        primary = row.get('primary_effect')
        if primary:
            item.update(primary)
        corroborated = (matches and len(inferred) == 1 and not routes and not explicit and not row.get('clarify')
                        and len(inferred[0]['alignment']) <= 2 and len(set(item.get('matched', []))) >= 3
                        and (matches[0].get('similarity') or 0) >= 0.6)
        if inferred and matches and (primary or corroborated):
            result['items'].insert(first_inferred, item)
        else:
            result['items'].append(item)


def resolve_tasks(tasks, lookup):
    # Only the original text crosses the lookup boundary. Task-local merge state
    # survives batch boundaries but never leaks into another evaluation case.
    requests = [(piece, result, merged) for pieces, result, merged in tasks for piece in pieces]
    targets = sorted(set(OBSERVERS.values()) | {'ctl.log.tail', 'check', 'test'})
    for start in range(0, len(requests), 64):
        chunk = requests[start:start + 64]
        batch = lookup([piece[1] for piece, _, _ in chunk], search=True, limit=5, targets=targets)
        for (piece, result, merged), row in zip(chunk, batch['results'], strict=True):
            if 'references' in batch:
                result['project'] = dict(**batch['references'], scope='Static tsconfig sites only. owner_only locates construction, not a member use or runtime execution.')
            append_items(result, merged, [piece], dict(targets=batch['targets'], results=[row]))


def evaluate(path, lookup):
    """External, independent questions. Count named entry points, never creative quality."""
    import json
    import time
    with path.open('rb') as stream:
        data = stream.read(1024*1024+1)
    if len(data) > 1024*1024:
        raise ValueError('evaluation file exceeds 1 MiB')
    cases = json.loads(data.decode('utf-8-sig'))
    if not isinstance(cases, list) or not cases:
        raise ValueError('expected a nonempty array of cases')
    tasks = []
    for index, case in enumerate(cases, 1):
        if not isinstance(case, dict) or not isinstance(case.get('text'), str):
            raise ValueError(f'case {index}: missing text')
        pieces = list(segments(case['text']))
        groups = case.get('expected')
        forbidden = case.get('forbidden', [])
        if not isinstance(forbidden, list) or any(not isinstance(n, str) or not n.strip() for n in forbidden):
            raise ValueError(f'case {index}: forbidden must list exact names')
        if not pieces or not isinstance(groups, list) or any(
                not isinstance(g, list) or not g or any(not isinstance(n, str) or not n.strip() for n in g) for g in groups):
            raise ValueError(f'case {index}: expected searchable text and an array of nonempty name groups')
        tasks.append((pieces, dict(items=[]), {}))
    started = time.monotonic()
    resolve_tasks(tasks, lookup)
    elapsed = round(time.monotonic()-started, 3)
    hits = total = complete = negatives = false_positives = violations = 0
    results = []
    for index, (case, (_, result, _)) in enumerate(zip(cases, tasks), 1):
        groups = case['expected']
        names = list(dict.fromkeys(card['name'] for item in result['items']
                                   for key in ('implementation', 'suggestions') for card in item.get(key, [])))[:5]
        missing = [g for g in groups if not set(g).intersection(names)]
        conflicting = [n for n in names if n in case.get('forbidden', ())]
        violations += bool(conflicting)
        if groups:
            total += len(groups)
            hits += len(groups) - len(missing)
            complete += not missing and not conflicting
        else:
            negatives += 1
            false_positives += bool(names)
        results.append(dict(case=index, candidates=names, missing=missing, conflicts=conflicting, negative=not groups))
    return dict(mode='evaluate', scope='retrieval only: first 5 unique implementation and suggestion names',
                semantic=tasks[0][1].get('semantic', {'status':'unused'}), batch_seconds=elapsed,
                goals=total, hits=hits, positive_cases=len(cases)-negatives, complete=complete,
                negatives=negatives, false_positives=false_positives, violations=violations, cases=results)
