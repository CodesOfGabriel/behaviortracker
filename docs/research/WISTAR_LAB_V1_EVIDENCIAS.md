# Wistar Lab V1 ? hist?rico experimental e evid?ncias

O Wistar Lab V1 estima focinho, centro da cabe?a, nuca e base da cauda em Campo Aberto e Labirinto Radial. O [guia de execu??o local](WISTAR_LAB_V1_LOCAL.md) descreve recortes, estados de orienta??o e sa?das. As grava??es de desenvolvimento, listas de quadros, anota??es e resultados por sess?o ficam no acervo privado.

## Experimentos que motivaram as mudan?as

A compara??o entre geometria, HRNet bruto e HRNet com Kalman mostrou que variar a margem modifica a cobertura. A disponibilidade de pontos precisa ser comparada com erro espacial e trocas de extremidades em refer?ncia humana. A auditoria tamb?m mostrou que defini??es de landmarks e crit?rios de visibilidade variam entre conjuntos. Esses achados motivaram a supervis?o de quatro pontos, a preserva??o das predi??es brutas e uma segunda passagem conservadora para quadros amb?guos.

## Resultados integrais, paridade e custo de infer?ncia

A exporta??o para ONNX foi comparada em FP32 com o modelo PyTorch. A regress?o confere coordenadas antes e depois do remapeamento, scores e decis?o no limiar. Os ensaios de integra??o tamb?m conferem o rel?gio do v?deo e a s?rie corporal com a camada anat?mica ativada. O [manifesto do ONNX](../../models/wistar_lab_v1/manifest.json) registra o grafo e a paridade t?cnica da exporta??o.

## Ensaios posteriores de recupera??o de orienta??o

Os ensaios investigaram fus?o conservadora, detec??o neural no quadro original e predi??o angular direta. A variante distribu?da usa a fus?o conservadora opcional no Campo Aberto e grava as estimativas em arquivo separado. A generaliza??o e a valida??o independente permanecem em avalia??o.

## Como interpretar e reproduzir os resultados

Use o [guia de valida??o](../VALIDATION_GUIDE.md#valida??o-do-wistar-lab-v1-e-da-recupera??o-de-orienta??o) para definir o erro espacial, PCK, cobertura, falsa emiss?o em oclus?o e invers?es. Reserve grava??es independentes por animal ou sess?o, preserve o rel?gio original e registre o modelo, a transforma??o de recorte e o backend de execu??o.

## Refer?ncias cient?ficas e t?cnicas

| Referência | Uso no projeto |
| --- | --- |
| Mathis et al. (2018), *DeepLabCut*. [Nature Neuroscience](https://doi.org/10.1038/s41593-018-0209-y) | Pose supervisionada com pontos definidos pelo pesquisador. |
| Nath et al. (2019), *Using DeepLabCut for 3D markerless pose estimation across species and behaviors*. [Nature Protocols](https://doi.org/10.1038/s41596-019-0176-0) · [Guia de anotação](https://github.com/DeepLabCut/DeepLabCut/blob/main/docs/beginner-guides/labeling.md) | Seleção, anotação e refinamento de quadros difíceis. |
| He et al. (2016), *Deep Residual Learning for Image Recognition*. [CVPR](https://doi.org/10.1109/CVPR.2016.90) | Backbone ResNet e aprendizagem residual. |
| Ham e McDonald (2026), *Divergent behavioral strategies in Wistar and Wistar-Kyoto rats in a naturalistic task reveal mood disorder phenotypes*. [iScience](https://pubmed.ncbi.nlm.nih.gov/42006379/) | Precedente de quatro pontos supervisionados em ratos e adoção de um protocolo específico. |
| Biderman, Whiteway et al. (2024), *Lightning Pose*. [Nature Methods](https://doi.org/10.1038/s41592-024-02319-1) | Incerteza, ablação temporal e contexto de imagens vizinhas como candidato de pesquisa. |
| Karashchuk et al. (2021), *Anipose*. [Cell Reports](https://doi.org/10.1016/j.celrep.2021.109730) | Candidatos de pose e consistência temporal como precedentes para a avaliação monocular. |
| De Almeida et al. (2022), *PyRAT*. [Frontiers in Neuroscience](https://doi.org/10.3389/fnins.2022.779106) · [Dados](https://zenodo.org/records/5883277) | Análise comportamental e benchmark externo de transferência. |
| *RGB-D Rat Behavioral Dataset* (2020). [Zenodo](https://doi.org/10.5281/zenodo.3636136) · [Artigo associado](https://doi.org/10.3758/s13428-020-01381-9) | Material complementar histórico para a pose de ratos. |
| Jankowski et al. (2023), *An automated, low-latency environment for studying the neural basis of behavior in freely moving rats* (RIFF). [BMC Biology](https://doi.org/10.1186/s12915-023-01660-9) | Dados e precedentes para separar direções de cabeça e corpo. |
| Yu et al. (2021), *AP-10K*. [NeurIPS Datasets and Benchmarks](https://arxiv.org/abs/2108.12617) | Inicialização anatômica avaliada como hipótese no fatorial preparado. |
| Ye et al. (2024), *SuperAnimal pretrained pose estimation models for behavioral analysis*. [Nature Communications](https://doi.org/10.1038/s41467-024-48792-2) | Transferência supervisionada e adaptação entre domínios. |
| Sturman et al. (2020), *Deep learning-based behavioral analysis reaches human accuracy and is capable of outperforming commercial solutions*. [Neuropsychopharmacology](https://doi.org/10.1038/s41386-020-0776-y) · [Dados](https://doi.org/10.5281/zenodo.3608658) | Origem rastreada do OFT5 e validação separada de eventos de rearing. |
| Microsoft, *ONNX Runtime*. [Documentação](https://onnxruntime.ai/docs/) · [Otimizações de grafo](https://onnxruntime.ai/docs/performance/model-optimizations/graph-optimizations.html) | Implantação, otimização e validação no hardware-alvo. |
| Le et al. (2024), *Markerless Mouse Tracking for Social Experiments*. [eNeuro](https://doi.org/10.1523/ENEURO.0154-22.2023) | Precedente de fusão clássica e neural em contexto multi-animal. |
| Geuther et al. (2019), *Robust mouse tracking in complex environments using neural networks*. [Communications Biology](https://doi.org/10.1038/s42003-019-0362-1) | Comparação de segmentação, classificação e regressão circular. |
| Lv et al. (2024), *STPoseNet*. [iScience](https://pmc.ncbi.nlm.nih.gov/articles/PMC11070338/) | Retorno ao quadro original quando o recorte falha. |
| Gomez-Marin et al. (2012), *Automated Tracking of Animal Posture and Movement during Exploration and Sensory Orientation Behaviors*. [PLOS ONE](https://doi.org/10.1371/journal.pone.0041642) | Eixo curvilíneo como descrição geométrica complementar. |
| Robinson et al. (2025), *DIPLOMAT: multi-animal tracking with efficient manual editing*. [Preprint bioRxiv](https://pmc.ncbi.nlm.nih.gov/articles/PMC12407788/) | Preservação de mapas de candidatos e revisão humana em rastreamento multi-animal. |
