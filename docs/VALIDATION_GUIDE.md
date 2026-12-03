# Procedimentos de validação com dados próprios

Este guia preserva os procedimentos reutilizáveis do piloto de desenvolvimento,
sem distribuir seus vídeos, seleção de frames, anotações ou resultados privados.
Use somente dados cuja utilização esteja autorizada e mantenha entradas e saídas
de pesquisa em `private/`, `datasets/` ou `training-runs/`. As condições de acesso
estão no [DATASET_CARD.md](research/DATASET_CARD.md).

## Referência humana

Defina os pontos anatômicos, visibilidade, oclusão, categorias e critérios de
exclusão antes da anotação. Preserve SHA-256 do vídeo, protocolo, dimensões,
timestamps, identificação de animal/sessão e a separação de treino/validação/teste.
Reserve gravações independentes antes de ajustar parâmetros; não trate frames
adjacentes do mesmo vídeo como amostras independentes.

O editor de referência humana implementa importação de manifesto e conferência
de vídeo, rascunho, envio à revisão e aprovação/rejeição por outro identificador.
A identidade é declarada no formulário: a auditoria deve verificar quem utilizou
cada identificador. Os observadores devem trabalhar independentemente, sem
consultar as predições. Registre discordâncias antes da adjudicação e preserve
as exportações CSV/JSON e o histórico. O fluxo e os controles disponíveis dependem
da interface do protocolo; veja [o estado da implementação](IMPLEMENTATION_STATUS.md).

### Conjunto de Campo Aberto por animal e sessão

Crie um catálogo em diretório privado com `scripts/behavior/oft_dataset_registry.py inspect PASTA_DE_VIDEOS DIRETORIO_NOVO --ffprobe FFPROBE`.
O catálogo registra o SHA-256 do original, a orientação de exibição, os metadados técnicos e os PTS. Importe `annotation-plan.json` em **Arquivos › Referência humana** do experimento correspondente para anotar os quadros selecionados por tempo. O plano inicia com a partição pendente. Os cinco pontos são focinho, centro da cabeça, nuca, meio do dorso e base da cauda. Registre a visibilidade sem coordenadas quando o ponto não puder ser reconhecido diretamente. Preserve as definições das referências históricas.

Quando há mais de um experimento correspondente, use **Gravação do plano** para trocar de vídeo. O plano permanece carregado durante a sessão. O aplicativo reabre o original em cache após conferir o SHA-256 dos bytes. Se ele estiver indisponível, selecione o original manualmente. **Enviar e avançar** passa para o próximo ponto planejado que aquele anotador ainda precisa enviar. Pontos enviados ou aprovados entram na contagem de progresso, e rascunhos continuam pendentes.

Para anotar uma coleção de Campo Aberto, selecione **Anotar conjunto de vídeos** na tela de experimentos. Abra o plano e a pasta dos originais uma vez. **Gravação do plano** troca de vídeo mantendo o anotador e o revisor. O aplicativo usa o nome do arquivo para localizar o candidato e confere seu SHA-256 antes de abrir o editor. A verificação lê apenas o vídeo selecionado, em blocos, e usa o original no local em que foi selecionado. Cada gravação salva as anotações pelo hash e exporta o mesmo JSON de referência humana. Referências anteriormente armazenadas em um experimento continuam acessíveis em **Arquivos › Referência humana** daquele experimento.

Revise `review.csv` com o registro de laboratório. Use IDs consistentes de animal e sessão, informe a condição e registre a fonte da confirmação em `evidence`. Use `origin_group` para versões da mesma gravação que têm hashes diferentes. Em `prior_use`, `development` identifica material já usado para treino ou ajuste, `independent` exige independência confirmada dos modelos e critérios em avaliação e `unknown` mantém a gravação fora da seleção de teste. A opção `--development-evidence` carrega evidências já conhecidas por SHA-256.

Execute `scripts/behavior/oft_dataset_registry.py freeze CATALOGO_JSON REVISAO_CSV DIRETORIO_NOVO` para gravar `splits.json` e o plano com as partições definidas. A divisão aproximada 60/20/20 se aplica a grupos ligados por animal, sessão, hash ou origem. A quantidade de vídeos por partição pode variar. Use o mesmo arquivo como `--splits` em `scripts/behavior/build_oft_dataset.py` para manter a partição dos intervalos comportamentais. Reserve as referências de teste para a avaliação final. Anote também intervalos contínuos em um protocolo próprio para avaliar eventos e duração do rearing.

Para acrescentar exemplos de treino difíceis, use a execução local concluída e congelada para aquela gravação. O seletor procura quadros com caixa utilizável, alterna entre sinais de dificuldade e exige distância mínima dos quadros já planejados. Quando existe um artefato Wistar Lab verificável, também considera baixa confiança anatômica e possíveis discordâncias de orientação com a silhueta. O comando usa 10 quadros adicionais por gravação de treino e 0,75 s de separação por padrão.

```sh
python scripts/behavior/select_oft_annotation_frames.py \
  --catalog CATALOGO_JSON --splits SPLITS_JSON --tracking-run VIDEO_TREINO=EXECUCAO_LOCAL \
  --output DIRETORIO_PRIVADO_DA_RODADA
```

Importe o novo `annotation-plan.json` em **Anotar conjunto de vídeos**. Na próxima rodada, passe o plano anterior por `--previous`. Os quadros de validação e teste permanecem iguais aos do plano congelado, e a seleção por rastreamento aceita apenas vídeos da partição de treino. `selection-audit.json` registra os sinais e a procedência para o curador. O editor recebe somente os dados de localização do quadro, para o observador marcar os pontos sem conhecer as previsões.

Após congelar a divisão, importe o novo plano no editor para carregar o ID de animal revisado. Em **Anotar conjunto de vídeos**, use **Exportar referências de desenvolvimento** para reunir as aprovações de treino e validação. **Exportar referências de teste** gera outro arquivo quando os cinco pontos de todos os quadros de teste estiverem aprovados. As duas opções podem ser usadas com os originais fechados. O exportador de pose confere cada referência com o catálogo e extrai os PNGs dos originais.

```sh
python scripts/behavior/build_oft_pose_dataset.py \
  --catalog CATALOGO_JSON --splits SPLITS_JSON --video-folder ORIGINAIS \
  --reference oft-referencias-development.json --output DIRETORIO_PRIVADO_NOVO
```

**Exportar JSON** continua disponível por gravação. Passe cada arquivo individual com `--reference` se trabalhar nesse formato. O modo padrão exporta treino e validação, identifica a partição de cada imagem e registra a origem do rótulo, o PTS e o hash da imagem. Pontos oclusos, fora do quadro, incertos ou sem anotação permanecem sem coordenadas. Para o teste final, use `--partition test` em outro diretório com `oft-referencias-test.json`. O exportador verifica o SHA-256 do original e o PTS usado na extração.

### Treino e avaliação de pose em várias gravações

Use o ambiente Python de pesquisa Wistar, com PyTorch e DeepLabCut. Para cada gravação, use uma execução concluída de Campo Aberto pelo modo **Máquina local**, com o original na orientação exibida. Informe a pasta com `request.json`, `status.json` e `samples.jsonl` (no Windows, fica em `%APPDATA%\com.behavetracker.desktop\local-tracking\ID_DA_EXECUCAO`). O treinador confere o SHA-256 dos bytes processados e o PTS dos quadros. Se o trabalho usou uma cópia otimizada, execute o rastreamento no original para montar os recortes desta avaliação.

```sh
python scripts/behavior/oft_anatomy_lab.py fit --model cnn5 \
  --dataset DESENVOLVIMENTO/pose-dataset.json --catalog CATALOGO_JSON --splits SPLITS_JSON \
  --config models/wistar_df_v2/pytorch_config.yaml \
  --tracking-run VIDEO_TREINO_A=EXECUCAO_A --tracking-run VIDEO_TREINO_B=EXECUCAO_B \
  --output DIRETORIO_PRIVADO_DE_PESOS
```

Repita `--tracking-run` para cada gravação presente na partição de treino exportada. Apenas a partição `train` entra no ajuste. O relatório identifica as gravações, os hashes de entrada, os recortes disponíveis e os alvos visíveis que chegam à rede. Em vídeos com compensação de câmera, a caixa que o rastreador expressa em coordenadas do piso é projetada no quadro original antes do recorte. O `cnn5` serve como candidato de referência simples. Para a comparação HRNet, use `--model hrnet --initial SNAPSHOT_WISTAR_VERIFICADO`. Em predição, esse comando sem `--checkpoint` roda o HRNet original.

Rode o mesmo script com `predict --partition validation`, `--checkpoint DIRETORIO_PRIVADO_DE_PESOS/model.pt` e uma execução local por gravação congelada da validação. Use os relatórios de validação para escolher modelo e limiar. Depois, com essas escolhas fixadas, repita com `--partition test`, o dataset de teste exportado à parte e suas execuções locais. A predição gera saídas por gravação sem ler os rótulos CSV. O comando a seguir avalia uma subpasta de cada vez com a referência correspondente.

```sh
python scripts/behavior/evaluate_oft_pose.py PREDICOES/VIDEO_ID METRICAS/VIDEO_ID \
  --reference DATASET/PARTICAO/VIDEO_ID/human-reference.csv \
  --thresholds LIMIAR_PREDEFINIDO
```

Quadros sem caixa observada continuam no denominador de cobertura e de PCK. Reporte a cobertura junto do erro e das inversões. Compare os candidatos sobre as mesmas execuções locais para medir o efeito da pose com recortes iguais. Mantenha pesos, relatórios e dados experimentais na pasta privada.

Para incluir o Wistar Lab ResNet-50 já disponibilizado pelo aplicativo, rode `scripts/behavior/predict_oft_wistar_baseline.py` no ambiente Python local do app, com o ONNX Runtime da versão do manifesto. Passe os mesmos `--dataset`, `--catalog`, `--splits`, `--partition` e `--tracking-run` da predição, mais `--model-dir` para a pasta `wistar-lab-v1` e um `--output` próprio. A comparação usa a mesma caixa original por quadro. Cada modelo aplica sua própria transformação de entrada. O Wistar Lab oferece quatro dos cinco pontos canônicos. O ponto ausente entra como não emitido na medida de cobertura. Informe a segunda predição com `--compare-to` no avaliador e use `--pair-thresholds` para indicar os limiares previamente escolhidos.

Para comparar as execuções completas, passe a pasta de saída de cada predição e o limiar selecionado na validação.

```sh
python scripts/behavior/benchmark_oft_pose_cohort.py \
  --dataset DATASET/pose-dataset.json --catalog CATALOGO_JSON --splits SPLITS_JSON --partition validation \
  --candidate WistarLab PREDICAO_WISTAR LIMIAR_WISTAR \
  --candidate HRNet PREDICAO_HRNET LIMIAR_HRNET --output BENCHMARK_PRIVADO
```

O relatório agrupa gravações repetidas pelo ID congelado de animal e dá o mesmo peso a cada animal na média final. O PCK considera todos os pontos humanos visíveis, inclusive aqueles sem predição. O relatório inclui PCK até 10 px e até 10% da diagonal da caixa observada, emissão sobre pontos oclusos ou fora de vista e inversões de cabeça e cauda. O erro pareado usa os pontos visíveis emitidos por ambos os candidatos e mostra a cobertura desse subconjunto. A tabela de tempo mede apenas a etapa de inferência. Compare o tempo com a mesma máquina, dispositivo, número de threads e tamanho de lote.

Depois de escolher os finalistas na validação, registre a escolha antes de avaliar o teste.

```sh
python scripts/behavior/freeze_oft_pose_test.py \
  --validation-report BENCHMARK_VALIDACAO/report.json \
  --candidate WistarLab --candidate HRNet --output PLANO_TESTE_PRIVADO.json
```

Use `--partition test --test-plan PLANO_TESTE_PRIVADO.json` no benchmark final. Passe as predições do teste com os mesmos nomes e limiares dos candidatos escolhidos. O benchmark verifica os pesos, a configuração, o runtime e o código de avaliação antes de pontuar. O novo relatório registra os hashes do plano de teste e do relatório de validação.

### Verificação do candidato em ONNX

Use o ambiente de pesquisa com PyTorch, DeepLabCut e ONNX para gerar o grafo. Passe em `--runtime-python` o Python local do aplicativo com a versão de ONNX Runtime indicada no manifesto Wistar Lab. Informe os recortes usados na validação e o limiar escolhido nessa partição. Para um candidato HRNet, informe também o snapshot de inicialização com `--initial`.

```sh
python scripts/behavior/export_oft_pose_onnx.py \
  --dataset DESENVOLVIMENTO/pose-dataset.json --catalog CATALOGO_JSON --splits SPLITS_JSON \
  --checkpoint PESOS_PRIVADOS/model.pt --config models/wistar_df_v2/pytorch_config.yaml \
  --runtime-python PYTHON_LOCAL_DO_APLICATIVO --tracking-run VIDEO_VALIDACAO=EXECUCAO_LOCAL \
  --threshold LIMIAR_FIXADO --output CANDIDATO_ONNX_PRIVADO
```

O script compara lotes de um e de vários quadros, mede a diferença nas coordenadas originais e confere as decisões de confiança e de aceitação espacial. O diretório de saída só é gravado após a paridade. Ele contém o grafo `pose.onnx`, a configuração do recorte e o relatório com os hashes. O candidato usa tensores RGB preparados pelo mesmo recorte do treinador, no formato NCHW float32. A paridade verifica a conversão do modelo. A precisão em animais independentes continua sendo medida no benchmark de teste.

## Comparação de filtros de pose

```sh
python3 scripts/compare-pose-filters.py \
  --pose private/validation/pose.csv \
  --reference private/validation/human-reference.csv \
  --video-sha256 SHA256_DO_VIDEO_ORIGINAL \
  --annotator OBSERVADOR_1 \
  --output private/validation/filter-comparison.json
```

Crie o diretório de saída e forneça as exportações da sua própria sessão. O
comparador preserva as entradas e escreve JSON, CSV e Markdown. MAE, RMSE e
PCK@5/10 px exigem pontos humanos visíveis, aprovados por outro identificador e
pareados no mesmo relógio nas variantes comparadas. Se houver dois observadores
aprovados no mesmo ponto, selecione um com `--annotator`. Confira a associação
entre pose e vídeo: o CSV canônico de pose não contém o SHA-256 do original.
PTS divergentes interrompem a comparação; sem referência aprovada, as métricas
espaciais ficam indisponíveis. Jitter, saltos, lacunas e cobertura são descritores,
não evidência de precisão anatômica. O filtro One Euro permanece experimental.

## Comparação anatômica em Campo Aberto

A [especificação pré-implementação do rastreamento anatômico V2](research/OFT_ANATOMICAL_TRACKING_V2.md)
documenta a auditoria do código, a variante híbrida proposta, as referências
primárias e os critérios de avaliação. O procedimento abaixo descreve a CLI atual.

Use `scripts/behavior/compare_oft_anatomy.py` para comparar os marcadores
existentes com o HRNet Wistar bruto e com o HRNet suavizado. Cada execução usa
o motor indicado em `--provider` para escolher recortes já observados. O HRNet e
o HRNet suavizado compartilham as mesmas predições. Para localizar erros de
recorte, o relatório indica onde faltou a caixa e onde um ponto humano ficou
fora dela. Trechos sem evidência suficiente ficam sem coordenadas. Pontes
curtas entre previsões compatíveis têm o estado `estimated`.

O comparador exporta focinho, centro da cabeça, nuca, dorso e base da cauda do
HRNet. A geometria atual fornece os dois marcadores de extremidade.
`--crop-margin` permite variar a margem externa por lado, como fração da caixa.
`--short-gap-crops` é uma intervenção diagnóstica opcional que usa a união de
caixas observadas vizinhas em lacunas curtas de detecção. A origem é registrada
como `neighbor_union`, separada de caixas observadas.

1. Selecione as gravações com `scripts/select-validation-pilot.py`. Prefira
   animais e sessões distintos e registre, antes da comparação, quais vídeos
   serão usados para desenvolvimento e quais ficarão reservados para o teste.
   Inclua caminhada, giros, recuo, rearing, parede e oclusão. Para medir duração
   das inversões, anote também sequências de quadros consecutivos. O trecho
   conhecido do CA01 em torno de 1:40 é útil como regressão de desenvolvimento.
2. Em **Arquivos › Referência humana**, anote `head_midpoint` como o centro da cabeça
   projetado na imagem, entre a linha dos olhos e a base das orelhas, e
   `tail_base` na junção da cauda com o tronco. Anote sobre o vídeo sem marcadores, use o estado de
   visibilidade de cada ponto, peça revisão por outro observador e exporte o
   CSV. Guarde o conjunto de referência e os relatórios em diretórios privados.
3. Use o vídeo efetivamente analisado, o `samples.jsonl` e seu
   `layer_manifest.json`. O CSV humano deve usar o SHA-256, os índices e o
   relógio desse vídeo. Se os motores receberam arquivos diferentes (por
   exemplo, original e cópia otimizada), faça uma avaliação por arquivo com
   referência nas coordenadas correspondentes e compare as variantes dentro de
   cada execução. Para isolar o efeito do motor, rode os dois sobre a mesma
   entrada quando possível. Mantenha um manifesto que relacione variantes da
   mesma gravação para que elas integrem a mesma partição.

Exemplo com o ambiente Python Wistar da aplicação, que já inclui DeepLabCut,
PyTorch, NumPy e OpenCV. O diretório de pesos contém o `pytorch_config.yaml` e
o checkpoint HRNet conferidos pelos hashes do pacote Wistar D+F v2.

```sh
python scripts/behavior/compare_oft_anatomy.py \
  --video private/validation/recording.mp4 --video-sha256 SHA256_DO_VIDEO \
  --samples private/validation/samples.jsonl \
  --manifest private/validation/layer_manifest.json \
  --models /caminho/para/models/wistar_df_v2 \
  --provider local --device cpu \
  --reference private/validation/human-reference.csv \
  --output private/validation/anatomy-local
```

No Colab, disponibilize a mesma revisão do repositório e use
`--provider colab --device cuda` em um runtime com GPU e DeepLabCut 3.0.2.
Use os artefatos da execução Colab como entrada. A opção `--ffprobe` aceita o
caminho do FFprobe empacotado pelo aplicativo. Use `--start-frame` e
`--end-frame` (exclusivo) para isolar um trecho. Preserve o limiar de confiança
escolhido no conjunto de desenvolvimento ao rodar o teste. O limiar inicial
é 0,60 e pode ser definido com `--confidence`. O score é a saída da rede.

O comparador escreve `predictions.csv` e `report.json` em um diretório novo.
`hrnet_candidates.csv` preserva os candidatos brutos, seus scores e a decisão
do filtro. `crops.csv` registra a caixa passada ao DLC e os offsets e escalas do
recorte efetivamente aplicado.
Ele registra tempos de carga, leitura, inferência e filtro separadamente. O
baseline vem dos artefatos existentes. Para medir o tempo do motor completo
ou a latência do Colab, registre também as execuções originais e os tempos de
decodificação, detecção, renderização e transferência conforme o ambiente. O
relatório registra a versão temporal do baseline para identificar artefatos
históricos.

Com referência aprovada, o relatório inclui erro mediano e P95 em pixels,
PCK a 10 px, cobertura entre pontos visíveis e inversões nos quadros em que
ambos os pontos são visíveis e comparáveis. Uma inversão exige que cada
previsão fique mais próxima do outro ponto com uma margem de 10% da distância
humana cabeça–cauda. A duração de cada episódio é um limite inferior entre
quadros consecutivos anotados. Estimativas em lacunas são contabilizadas à
parte. Sem referência aprovada, o campo de precisão fica indisponível.

## Validação do Wistar Lab V1 e da recuperação de orientação

1. Congele o vídeo original e seus PTS, as caixas, a transformação dos recortes e o SHA-256 do modelo. Compare OpenCV, Wistar Lab V1 e a segunda passagem com a mesma configuração corporal. Confira a igualdade das métricas clássicas e dos PTS ao ativar a anatomia. Na ablação de recorte, registre cada mudança de caixa e a ocupação efetiva do animal na entrada da rede.
2. Anote visibilidade e localização por landmark de forma cega. Para orientação, registre uma seta humana do posterior para o anterior com a predição oculta. Depois, em uma etapa assistida, revise a qualidade do eixo e a identidade da extremidade anterior. Mantenha identificação do observador, procedência da anotação, frame e PTS. Divida o acervo por sessão ou animal e reserve uma partição separada para ajuste de limiares. Quadros de uma gravação usada no desenvolvimento servem para regressão.
3. Calcule o erro espacial em pixels originais. Registre separadamente PCK a 10 px e PCK a 10% da distância humana entre o centro da cabeça e a base da cauda, incluindo o denominador elegível. Compare candidatos brutos e acertos emitidos, cobertura de pontos visíveis, falsa emissão em oclusão e qualidade dos novos sentidos. Relate erro polar, casos acima de 90° e 150° e inversões por troca das duas extremidades. Use erro axial módulo 180° quando houver apenas um eixo geométrico.
4. Meça recorte, inferência, tracking e exportação separadamente. Teste paridade FP32 no tensor, na coordenada remapeada e nas decisões do limiar. Inclua padding, oclusões e casos limítrofes. Registre tolerâncias, backend e tempo de processamento de vídeo completo à parte. Compare as condições de referência com o mesmo suporte de quadros.

O [registro de evidências do Wistar Lab V1](research/WISTAR_LAB_V1_EVIDENCIAS.md) documenta as amostras e os resultados das duas gravações de desenvolvimento. A [documentação da execução local](research/WISTAR_LAB_V1_LOCAL.md) descreve as saídas e a opção de recuperação.

## Benchmark do motor OpenCV

```sh
python3 scripts/benchmark-opencl.py \
  --case sessao:private/validation/video.mp4:private/validation/config.json \
  --python PYTHON_COM_OPENCV \
  --warmups 1 --repeats 2 --versions current \
  --output private/validation/benchmark.json
```

Use geometria/configuração própria, registre o ambiente, carga da máquina,
versões e hashes. O script registra CPU/OpenCL, cobertura, recursos, tempos e
comparações pareadas. `OpenCL solicitado` só indica uso efetivo da GPU quando
`computeBackend` o confirmar. Comparações com `--versions both` incluem todas
as diferenças entre `HEAD` e a árvore de trabalho. Tempo de processamento não
mede precisão anatômica. Consulte também o
[processamento clássico](local-classical-processing.md) para preparar filas de
revisão e comparar execuções preservando os dados originais.

## Limites e preservação

Testes sintéticos verificam contratos e regressões; não substituem anotação
independente, concordância entre observadores nem validação em novos animais e
sessões. Erros de início/fim de eventos exigem rótulos humanos temporais aprovados
e um comparador correspondente. Nenhum resultado ou tamanho de amostra é
estabelecido por este guia. Preserve os dados e ambientes em armazenamento privado
apropriado, conforme [REPRODUCIBILITY.md](REPRODUCIBILITY.md).
