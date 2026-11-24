# 西南大区赛竞赛系统

- 项目编号：project_036
- 创建日期：2026-11-24
- 状态：进行中

## 简介

为西南大区赛提供赛事控制、成绩统计、评委打分和现场投屏。

## 技术栈

- Python 3.13
- FastAPI
- SQLite
- HTML、CSS、JavaScript

## 快速开始

```powershell
python -m uvicorn src.app:app --host 127.0.0.1 --port 8000
```

## 数据与安全

赛事数据库保存在项目 `data` 目录。测试账号只用于本地开发环境，正式部署前必须更换账号和密钥。
