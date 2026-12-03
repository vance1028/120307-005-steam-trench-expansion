# 供热沟伸缩节热态检验与分段盖板移交

## 现场口径

mounts 的 install 给接头安装代次与允许行程。gauges 的 shell、pipe 对应温度读法，zeroSpan 是来件中相对测量的零点范围。caps 列需要一起可查的接口。handoff 的 closed 是确已盖，reopened 是现场恢复可接近。

thermal 给各安装代需要观察的温度阶段及位移合成上限。壳温只有经 calibration 的实际交叠范围才能用于管温阶段，合成窗口外保留未知。已闭合的盖板重新开启后单独核验相邻接口。

## 本地终端

使用 Node.js 24 及 npm，现场资料为合成数据。启动时输出本地端口 port。每个终端可使用单独的 JSON 资料文件。第二个参数可指定本机端口。

    node tools/local-site.mjs inputs.json
    npm test

GET /observations 按 stream 指定资料中顶层数组，cursor 为已读取条数，size 为页长（1 至 100）。响应包含原 records、下一游标 next 与 complete。游标仅反映传输位置，同一游标重复读取不会推进任何设备动作。

POST /receipt 接收含 id、payload 的 JSON，先把收到的对象输出到终端，再以 HTTP 202 回同 id 的 received。该回执仅证明字节已收到，真实现场与业务进度分别由各端资料给出。
